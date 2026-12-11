import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../config/env';
import { closePostgres, pool, withTransaction } from '../config/postgres';

async function resolveMigrationsDir(): Promise<string> {
  const localDir = path.resolve(__dirname, 'migrations');
  try {
    await fs.access(localDir);
    return localDir;
  } catch {
    return path.resolve(process.cwd(), 'src', 'db', 'migrations');
  }
}

export async function runMigrations(): Promise<string[]> {
  const migrationsDir = await resolveMigrationsDir();
  const entries = await fs.readdir(migrationsDir);
  const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const appliedResult = await pool.query<{ filename: string }>(
    'SELECT filename FROM schema_migrations',
  );
  const appliedSet = new Set(appliedResult.rows.map((r) => r.filename));
  const newlyApplied: string[] = [];

  for (const filename of sqlFiles) {
    if (appliedSet.has(filename)) {
      continue;
    }

    const sql = await fs.readFile(path.join(migrationsDir, filename), 'utf8');
    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING',
        [filename],
      );
    });

    newlyApplied.push(filename);
    logger.info({ filename }, 'Applied database migration');
  }

  return newlyApplied;
}

if (require.main === module) {
  runMigrations()
    .then(async (applied) => {
      logger.info({ appliedCount: applied.length }, 'Database migrations complete');
      await closePostgres();
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error({ err }, 'Database migration failed');
      await closePostgres();
      process.exit(1);
    });
}
