import { NextFunction, Request, Response } from 'express';
import { env, logger } from '../config/env';
import { redis } from '../config/redis';
import { TooManyRequestsError } from './errorHandler';

export interface RateLimiterOptions {
  windowSec?: number;
  maxRequests?: number;
  keyPrefix?: string;
  keyGenerator?: (req: Request) => string;
}

// Atomic INCR + EXPIRE in a single Lua script prevents orphan keys without a TTL
// if the Node process crashes between incrementing and setting expiry.
const RATE_LIMIT_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call("TTL", KEYS[1])
return { current, ttl }
`;

export function createRateLimiter(options: RateLimiterOptions = {}) {
  const windowSec = options.windowSec ?? env.RATE_LIMIT_WINDOW_SEC;
  const maxRequests = options.maxRequests ?? env.RATE_LIMIT_MAX_REQUESTS;
  const keyPrefix = options.keyPrefix ?? 'ratelimit';
  const keyGenerator =
    options.keyGenerator ??
    ((req: Request) => req.ip || req.socket.remoteAddress || 'unknown');

  return async function rateLimiterMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const clientKey = keyGenerator(req);
    const redisKey = `${keyPrefix}:${clientKey}`;

    try {
      const result = (await redis.eval(
        RATE_LIMIT_LUA,
        1,
        redisKey,
        String(windowSec),
      )) as [number, number];

      const currentCount = Number(result[0]);
      const ttlRemaining = Math.max(1, Number(result[1]));
      const remaining = Math.max(0, maxRequests - currentCount);
      const resetEpochSec = Math.floor(Date.now() / 1000) + ttlRemaining;

      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(resetEpochSec));

      if (currentCount > maxRequests) {
        next(
          new TooManyRequestsError(
            `Rate limit exceeded. Maximum ${maxRequests} requests per ${windowSec}s.`,
            ttlRemaining,
            { limit: maxRequests, windowSec, retryAfterSec: ttlRemaining },
          ),
        );
        return;
      }

      next();
    } catch (err) {
      // Fail open on Redis outage so cache unavailability does not halt order traffic.
      logger.warn({ err, redisKey }, 'Rate limiter bypassed due to Redis unavailability');
      next();
    }
  };
}
