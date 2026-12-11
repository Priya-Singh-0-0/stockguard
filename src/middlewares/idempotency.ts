import crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import { env, logger } from '../config/env';
import { redis } from '../config/redis';
import {
  BadRequestError,
  ConflictError,
  UnprocessableEntityError,
} from './errorHandler';

export interface IdempotentRequest extends Request {
  idempotencyKey?: string;
}

interface StoredIdempotencyRecord {
  state: 'PROCESSING' | 'COMPLETED';
  requestHash: string;
  statusCode?: number;
  body?: unknown;
  createdAt: number;
}

export interface IdempotencyOptions {
  required?: boolean;
  ttlSec?: number;
  keyPrefix?: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function computeRequestHash(req: Request): string {
  const canonical = JSON.stringify({
    method: req.method,
    path: `${req.baseUrl}${req.path}`,
    body: canonicalize(req.body ?? null),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function createIdempotencyMiddleware(options: IdempotencyOptions = {}) {
  const required = options.required ?? false;
  const ttlSec = options.ttlSec ?? env.IDEMPOTENCY_TTL_SEC;
  const keyPrefix = options.keyPrefix ?? 'idempotency';

  return async function idempotencyMiddleware(
    req: IdempotentRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const rawKey = req.header('Idempotency-Key');

    if (rawKey === undefined) {
      if (required) {
        next(new BadRequestError('Idempotency-Key header is required', 'MISSING_IDEMPOTENCY_KEY'));
        return;
      }
      next();
      return;
    }

    const key = rawKey.trim();
    if (key.length === 0 || key.length > 128) {
      next(
        new BadRequestError(
          'Idempotency-Key must be between 1 and 128 characters',
          'INVALID_IDEMPOTENCY_KEY',
        ),
      );
      return;
    }

    const requestHash = computeRequestHash(req);
    const redisKey = `${keyPrefix}:${req.method}:${req.baseUrl}${req.path}:${key}`;
    const processingRecord: StoredIdempotencyRecord = {
      state: 'PROCESSING',
      requestHash,
      createdAt: Date.now(),
    };

    try {
      const acquired = await redis.set(
        redisKey,
        JSON.stringify(processingRecord),
        'EX',
        ttlSec,
        'NX',
      );

      if (!acquired) {
        const existingRaw = await redis.get(redisKey);
        if (!existingRaw) {
          next(
            new ConflictError(
              'Concurrent request with this Idempotency-Key is being finalized; please retry',
              'IDEMPOTENCY_IN_FLIGHT',
            ),
          );
          return;
        }

        const existing = JSON.parse(existingRaw) as StoredIdempotencyRecord;

        if (existing.requestHash !== requestHash) {
          next(
            new UnprocessableEntityError(
              'Idempotency-Key was previously used with a different request payload',
              'IDEMPOTENCY_PAYLOAD_MISMATCH',
            ),
          );
          return;
        }

        if (existing.state === 'PROCESSING') {
          res.setHeader('Retry-After', '1');
          next(
            new ConflictError(
              'An identical request with this Idempotency-Key is currently in progress',
              'IDEMPOTENCY_IN_FLIGHT',
            ),
          );
          return;
        }

        res.setHeader('Idempotency-Replayed', 'true');
        res.status(existing.statusCode ?? 200).json(existing.body);
        return;
      }

      req.idempotencyKey = key;

      const originalJson = res.json.bind(res);
      let finalized = false;

      res.json = ((body: unknown): Response => {
        if (finalized) {
          return originalJson(body);
        }
        finalized = true;

        const statusCode = res.statusCode;

        // Transient 5xx errors must release the idempotency lock so clients can retry
        // with the same key once upstream dependencies recover.
        const persistOrRelease =
          statusCode >= 500
            ? redis.del(redisKey)
            : redis.set(
                redisKey,
                JSON.stringify({
                  state: 'COMPLETED',
                  requestHash,
                  statusCode,
                  body,
                  createdAt: processingRecord.createdAt,
                } satisfies StoredIdempotencyRecord),
                'EX',
                ttlSec,
              );

        persistOrRelease
          .catch((err) => {
            logger.warn({ err, redisKey }, 'Failed to finalize idempotency record in Redis');
          })
          .finally(() => {
            originalJson(body);
          });

        return res;
      }) as Response['json'];

      res.on('close', () => {
        if (!finalized) {
          redis.del(redisKey).catch((err) => {
            logger.warn({ err, redisKey }, 'Failed to clean up aborted idempotency lock');
          });
        }
      });

      next();
    } catch (err) {
      // Fall back to PostgreSQL unique constraint on orders.idempotency_key if Redis is down.
      logger.warn({ err, redisKey }, 'Redis idempotency unavailable; falling back to DB constraint');
      req.idempotencyKey = key;
      next();
    }
  };
}
