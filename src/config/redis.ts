import Redis from 'ioredis';
import { env, logger } from './env';

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 2,
  enableReadyCheck: true,
  connectTimeout: 5000,
  retryStrategy(times) {
    if (times > 10) {
      return null;
    }
    return Math.min(times * 100, 2000);
  },
});

redis.on('error', (err) => {
  logger.warn({ err }, 'Redis client connection error');
});

redis.on('ready', () => {
  logger.debug('Redis client ready');
});

export async function checkRedisHealth(): Promise<{ ok: boolean; latencyMs: number }> {
  const start = Date.now();
  try {
    const pong = await redis.ping();
    return { ok: pong === 'PONG', latencyMs: Date.now() - start };
  } catch (err) {
    logger.warn({ err }, 'Redis health check failed');
    return { ok: false, latencyMs: Date.now() - start };
  }
}

export async function closeRedis(): Promise<void> {
  if (redis.status === 'end') {
    return;
  }
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}
