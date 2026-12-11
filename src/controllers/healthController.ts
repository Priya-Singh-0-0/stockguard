import { Request, Response } from 'express';
import { checkPostgresHealth } from '../config/postgres';
import { checkRedisHealth } from '../config/redis';
import { paymentClient } from '../services/paymentClient';

export const healthController = {
  live(_req: Request, res: Response): void {
    res.status(200).json({
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  },

  async ready(_req: Request, res: Response): Promise<void> {
    const [postgres, redis] = await Promise.all([
      checkPostgresHealth(),
      checkRedisHealth(),
    ]);
    const paymentCircuitBreaker = paymentClient.getCircuitStats();

    const isReady = postgres.ok && redis.ok;
    const status = isReady ? 'ready' : 'unhealthy';

    res.status(isReady ? 200 : 503).json({
      status,
      timestamp: new Date().toISOString(),
      dependencies: {
        postgres,
        redis,
        paymentCircuitBreaker,
      },
    });
  },
};
