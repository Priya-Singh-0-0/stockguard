import http from 'node:http';
import { createApp } from './app';
import { env, logger } from './config/env';
import { closePostgres } from './config/postgres';
import { closeRedis } from './config/redis';

const app = createApp();
const server = http.createServer(app);

let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  logger.info({ signal }, 'Shutdown signal received; draining active connections');

  const forceExitTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out after 15s; forcing exit');
    process.exit(1);
  }, 15_000);
  forceExitTimer.unref();

  try {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });

    await Promise.all([closePostgres(), closeRedis()]);
    clearTimeout(forceExitTimer);
    logger.info('Graceful shutdown complete');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during graceful shutdown');
    process.exit(1);
  }
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled promise rejection');
});

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception');
  void shutdown('UNCAUGHT_EXCEPTION');
});

server.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'StockGuard OMS server listening');
});
