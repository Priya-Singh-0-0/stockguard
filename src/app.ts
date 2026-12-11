import { randomUUID } from 'node:crypto';
import express, { Application, NextFunction, Request, Response } from 'express';
import { logger } from './config/env';
import { errorHandler, notFoundHandler } from './middlewares/errorHandler';
import { createV1Router, V1RouterOptions } from './routes/v1';

export interface AppOptions {
  v1?: V1RouterOptions;
}

export function createApp(options: AppOptions = {}): Application {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const incomingId = req.header('X-Request-Id');
    const requestId =
      incomingId && incomingId.trim().length > 0 ? incomingId.trim() : randomUUID();

    req.headers['x-request-id'] = requestId;
    res.setHeader('X-Request-Id', requestId);

    const startHr = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
      logger.info(
        {
          requestId,
          method: req.method,
          path: req.originalUrl,
          statusCode: res.statusCode,
          durationMs: Number(durationMs.toFixed(2)),
        },
        'HTTP request completed',
      );
    });

    next();
  });

  app.use(express.json({ limit: '1mb' }));

  app.get('/', (_req: Request, res: Response) => {
    res.status(200).json({
      service: 'stockguard-oms',
      version: '1.0.0',
      health: {
        live: '/api/v1/health/live',
        ready: '/api/v1/health/ready',
      },
      apiBase: '/api/v1',
    });
  });

  app.use('/api/v1', createV1Router(options.v1));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
