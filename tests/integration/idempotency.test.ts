import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { closePostgres, pool } from '../../src/config/postgres';
import { closeRedis, redis } from '../../src/config/redis';
import { runMigrations } from '../../src/db/migrate';
import { paymentClient } from '../../src/services/paymentClient';

const app = createApp({
  v1: {
    rateLimit: {
      maxRequests: 500,
      windowSec: 60,
      keyPrefix: 'test-idempotency-rl',
    },
  },
});

describe('Distributed Idempotency Integration Tests', () => {
  beforeAll(async () => {
    await runMigrations();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE inventory_ledger, order_items, orders, products RESTART IDENTITY CASCADE');
    await redis.flushdb();
    paymentClient.setTransport(null);
    paymentClient.resetCircuit();
  });

  afterAll(async () => {
    await closePostgres();
    await closeRedis();
  });

  it('replays sequential duplicate requests without double-deducting stock', async () => {
    const productRes = await request(app).post('/api/v1/products').send({
      sku: 'IDEM-SSD-01',
      name: 'NVMe SSD 2TB',
      priceCents: 15900,
      stockQuantity: 10,
    });
    const productId = productRes.body.data.id as string;

    const payload = {
      customerId: 'cust-idem-seq',
      items: [{ productId, quantity: 2 }],
    };

    const first = await request(app)
      .post('/api/v1/orders')
      .set('Idempotency-Key', 'idem-seq-key-001')
      .send(payload);
    expect(first.status).toBe(201);
    expect(first.headers['idempotency-replayed']).toBeUndefined();

    const second = await request(app)
      .post('/api/v1/orders')
      .set('Idempotency-Key', 'idem-seq-key-001')
      .send(payload);
    expect(second.status).toBe(201);
    expect(second.headers['idempotency-replayed']).toBe('true');
    expect(second.body.data.id).toBe(first.body.data.id);

    const stockRes = await request(app).get(`/api/v1/products/${productId}`);
    expect(stockRes.body.data.stockQuantity).toBe(8);
  });

  it('rejects reusing an Idempotency-Key with a different payload (422)', async () => {
    const productRes = await request(app).post('/api/v1/products').send({
      sku: 'IDEM-MISMATCH-01',
      name: 'Mechanical Switch Pack',
      priceCents: 4500,
      stockQuantity: 20,
    });
    const productId = productRes.body.data.id as string;

    const first = await request(app)
      .post('/api/v1/orders')
      .set('Idempotency-Key', 'idem-mismatch-key-001')
      .send({
        customerId: 'cust-mismatch',
        items: [{ productId, quantity: 1 }],
      });
    expect(first.status).toBe(201);

    const mismatched = await request(app)
      .post('/api/v1/orders')
      .set('Idempotency-Key', 'idem-mismatch-key-001')
      .send({
        customerId: 'cust-mismatch',
        items: [{ productId, quantity: 4 }],
      });
    expect(mismatched.status).toBe(422);
    expect(mismatched.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');

    const stockRes = await request(app).get(`/api/v1/products/${productId}`);
    expect(stockRes.body.data.stockQuantity).toBe(19);
  });

  it('blocks concurrent in-flight duplicate requests with 409 IDEMPOTENCY_IN_FLIGHT', async () => {
    const productRes = await request(app).post('/api/v1/products').send({
      sku: 'IDEM-RACE-01',
      name: 'USB-C Hub',
      priceCents: 6500,
      stockQuantity: 10,
    });
    const productId = productRes.body.data.id as string;

    paymentClient.setTransport(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { paymentReference: 'pay_delayed_ok', provider: 'test-delayed' };
    });

    const payload = {
      customerId: 'cust-race',
      items: [{ productId, quantity: 3 }],
    };

    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/v1/orders')
        .set('Idempotency-Key', 'idem-concurrent-001')
        .send(payload),
      request(app)
        .post('/api/v1/orders')
        .set('Idempotency-Key', 'idem-concurrent-001')
        .send(payload),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);

    const conflict = r1.status === 409 ? r1 : r2;
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_IN_FLIGHT');

    const stockRes = await request(app).get(`/api/v1/products/${productId}`);
    expect(stockRes.body.data.stockQuantity).toBe(7);
  });

  it('falls back to PostgreSQL unique constraint if Redis cache is evicted', async () => {
    const productRes = await request(app).post('/api/v1/products').send({
      sku: 'IDEM-DB-FALLBACK',
      name: 'DisplayPort Cable',
      priceCents: 1900,
      stockQuantity: 10,
    });
    const productId = productRes.body.data.id as string;

    const payload = {
      customerId: 'cust-fallback',
      items: [{ productId, quantity: 2 }],
    };

    const first = await request(app)
      .post('/api/v1/orders')
      .set('Idempotency-Key', 'idem-durable-db-key')
      .send(payload);
    expect(first.status).toBe(201);

    await redis.flushdb();

    const afterEviction = await request(app)
      .post('/api/v1/orders')
      .set('Idempotency-Key', 'idem-durable-db-key')
      .send(payload);
    expect(afterEviction.status).toBe(201);
    expect(afterEviction.body.data.id).toBe(first.body.data.id);

    const stockRes = await request(app).get(`/api/v1/products/${productId}`);
    expect(stockRes.body.data.stockQuantity).toBe(8);
  });
});
