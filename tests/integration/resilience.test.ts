import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { closePostgres, pool } from '../../src/config/postgres';
import { closeRedis, redis } from '../../src/config/redis';
import { runMigrations } from '../../src/db/migrate';
import {
  PaymentDeclinedError,
  ServiceUnavailableError,
} from '../../src/middlewares/errorHandler';
import { paymentClient } from '../../src/services/paymentClient';

const app = createApp({
  v1: {
    rateLimit: {
      maxRequests: 500,
      windowSec: 60,
      keyPrefix: 'test-resilience-rl',
    },
  },
});

describe('Resilience, Circuit Breaker & Rate Limiter Integration Tests', () => {
  beforeAll(async () => {
    await runMigrations();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE inventory_ledger, order_items, orders, products RESTART IDENTITY CASCADE');
    await redis.flushdb();
    paymentClient.setTransport(null);
    paymentClient.resetCircuit();
    paymentClient.configure({
      failureThreshold: 5,
      resetTimeoutMs: 10000,
      timeoutMs: 2000,
    });
  });

  afterAll(async () => {
    await closePostgres();
    await closeRedis();
  });

  it('compensates reserved inventory on payment decline without tripping the circuit breaker', async () => {
    const productRes = await request(app).post('/api/v1/products').send({
      sku: 'RES-DECLINE-01',
      name: 'Studio Headphones',
      priceCents: 29900,
      stockQuantity: 5,
    });
    const productId = productRes.body.data.id as string;

    paymentClient.setTransport(async () => {
      throw new PaymentDeclinedError('Card declined by issuer');
    });

    const orderRes = await request(app).post('/api/v1/orders').send({
      customerId: 'cust-declined',
      items: [{ productId, quantity: 2 }],
    });
    expect(orderRes.status).toBe(402);
    expect(orderRes.body.error.code).toBe('PAYMENT_DECLINED');

    const productAfter = await request(app).get(`/api/v1/products/${productId}`);
    expect(productAfter.body.data.stockQuantity).toBe(5);
    expect(productAfter.body.data.reservedQuantity).toBe(0);

    const breakerStats = paymentClient.getCircuitStats();
    expect(breakerStats.state).toBe('CLOSED');
    expect(breakerStats.failureCount).toBe(0);
  });

  it('trips circuit to OPEN on consecutive upstream failures, fast-fails, and recovers via HALF_OPEN', async () => {
    paymentClient.configure({
      failureThreshold: 3,
      resetTimeoutMs: 250,
      timeoutMs: 500,
    });

    const productRes = await request(app).post('/api/v1/products').send({
      sku: 'RES-CB-01',
      name: 'Condenser Microphone',
      priceCents: 18900,
      stockQuantity: 10,
    });
    const productId = productRes.body.data.id as string;

    let upstreamCalls = 0;
    paymentClient.setTransport(async () => {
      upstreamCalls += 1;
      throw new ServiceUnavailableError('Gateway 503', 'PAYMENT_GATEWAY_ERROR');
    });

    for (let i = 0; i < 3; i += 1) {
      const res = await request(app).post('/api/v1/orders').send({
        customerId: `cust-fail-${i}`,
        items: [{ productId, quantity: 1 }],
      });
      expect(res.status).toBe(503);
    }

    expect(upstreamCalls).toBe(3);
    expect(paymentClient.getCircuitStats().state).toBe('OPEN');

    // Subsequent call must fast-fail without hitting upstream transport.
    const fastFailRes = await request(app)
      .post('/api/v1/orders')
      .set('Idempotency-Key', 'idem-retryable-after-open')
      .send({
        customerId: 'cust-fast-fail',
        items: [{ productId, quantity: 2 }],
      });
    expect(fastFailRes.status).toBe(503);
    expect(fastFailRes.body.error.code).toBe('CIRCUIT_BREAKER_OPEN');
    expect(upstreamCalls).toBe(3);

    // Wait past resetTimeoutMs and restore healthy downstream.
    await new Promise((resolve) => setTimeout(resolve, 300));
    paymentClient.setTransport(async () => ({
      paymentReference: 'pay_recovered_001',
      provider: 'test-recovered',
    }));

    // Retrying with the same Idempotency-Key must succeed because 503 released the lock.
    const recoveredRes = await request(app)
      .post('/api/v1/orders')
      .set('Idempotency-Key', 'idem-retryable-after-open')
      .send({
        customerId: 'cust-fast-fail',
        items: [{ productId, quantity: 2 }],
      });
    expect(recoveredRes.status).toBe(201);
    expect(recoveredRes.body.data.status).toBe('CONFIRMED');
    expect(paymentClient.getCircuitStats().state).toBe('CLOSED');

    const stockRes = await request(app).get(`/api/v1/products/${productId}`);
    expect(stockRes.body.data.stockQuantity).toBe(8);
    expect(stockRes.body.data.reservedQuantity).toBe(0);
  });

  it('aborts hanging payment gateway requests at timeout and compensates stock', async () => {
    paymentClient.configure({
      failureThreshold: 5,
      resetTimeoutMs: 5000,
      timeoutMs: 100,
    });

    const productRes = await request(app).post('/api/v1/products').send({
      sku: 'RES-TIMEOUT-01',
      name: 'Audio Interface',
      priceCents: 22000,
      stockQuantity: 6,
    });
    const productId = productRes.body.data.id as string;

    paymentClient.setTransport(
      (_req, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new ServiceUnavailableError('Gateway timed out', 'PAYMENT_GATEWAY_TIMEOUT'));
          });
        }),
    );

    const res = await request(app).post('/api/v1/orders').send({
      customerId: 'cust-timeout',
      items: [{ productId, quantity: 3 }],
    });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('PAYMENT_GATEWAY_TIMEOUT');

    const stockRes = await request(app).get(`/api/v1/products/${productId}`);
    expect(stockRes.body.data.stockQuantity).toBe(6);
    expect(stockRes.body.data.reservedQuantity).toBe(0);
  });

  it('enforces Redis sliding/fixed window rate limits while keeping health probes unthrottled', async () => {
    const throttledApp = createApp({
      v1: {
        rateLimit: {
          maxRequests: 3,
          windowSec: 30,
          keyPrefix: 'test-strict-rl',
        },
      },
    });

    for (let expectedRemaining = 2; expectedRemaining >= 0; expectedRemaining -= 1) {
      const okRes = await request(throttledApp).get('/api/v1/products');
      expect(okRes.status).toBe(200);
      expect(okRes.headers['x-ratelimit-limit']).toBe('3');
      expect(okRes.headers['x-ratelimit-remaining']).toBe(String(expectedRemaining));
    }

    const blockedRes = await request(throttledApp).get('/api/v1/products');
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(blockedRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    const healthRes = await request(throttledApp).get('/api/v1/health/live');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');
  });
});
