import dotenv from 'dotenv';
import pino from 'pino';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .optional(),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgres://stockguard:stockguard@localhost:5432/stockguard'),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),
  PG_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),
  PG_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).default(5000),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  RATE_LIMIT_WINDOW_SEC: z.coerce.number().int().min(1).default(60),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).default(100),
  IDEMPOTENCY_TTL_SEC: z.coerce.number().int().min(1).default(86400),
  PAYMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(2000),
  CIRCUIT_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(5),
  CIRCUIT_BREAKER_RESET_TIMEOUT_MS: z.coerce.number().int().min(100).default(10000),
  PAYMENT_GATEWAY_URL: z.string().url().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const resolvedLogLevel =
  parsed.data.LOG_LEVEL ?? (parsed.data.NODE_ENV === 'test' ? 'silent' : 'info');

export const env = {
  ...parsed.data,
  LOG_LEVEL: resolvedLogLevel,
} as const;

export const logger = pino({
  level: env.LOG_LEVEL,
  base: {
    service: 'stockguard-oms',
    env: env.NODE_ENV,
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});
