import { Pool, PoolClient } from 'pg';
import { env, logger } from './env';

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: env.PG_POOL_MAX,
  idleTimeoutMillis: env.PG_IDLE_TIMEOUT_MS,
  connectionTimeoutMillis: env.PG_CONNECTION_TIMEOUT_MS,
});

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected PostgreSQL pool error on idle client');
});

/**
 * Executes a callback inside an explicit ACID transaction.
 * Automatically commits on resolution and rolls back on any thrown error.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      logger.error({ err: rollbackErr }, 'Failed to rollback PostgreSQL transaction');
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function checkPostgresHealth(): Promise<{ ok: boolean; latencyMs: number }> {
  const start = Date.now();
  try {
    await pool.query('SELECT 1');
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    logger.warn({ err }, 'PostgreSQL health check failed');
    return { ok: false, latencyMs: Date.now() - start };
  }
}

export async function closePostgres(): Promise<void> {
  await pool.end();
}
