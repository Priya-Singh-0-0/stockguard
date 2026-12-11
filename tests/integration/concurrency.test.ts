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
      keyPrefix: 'test-concurrency-rl',
    },
  },
});

describe('Concurrency & Inventory Lock Integration Tests', () => {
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

  it('prevents overselling under 30 concurrent flash-sale requests for 5 units', async () => {
    const productRes = await request(app).post('/api/v1/products').send({
      sku: 'FLASH-GPU-001',
      name: 'Limited Edition Workstation GPU',
      priceCents: 79900,
      stockQuantity: 5,
    });
    expect(productRes.status).toBe(201);
    const productId = productRes.body.data.id as string;

    const attempts = Array.from({ length: 30 }, (_, idx) =>
      request(app)
        .post('/api/v1/orders')
        .send({
          customerId: `cust-flash-${idx}`,
          items: [{ productId, quantity: 1 }],
        }),
    );

    const responses = await Promise.all(attempts);
    const created = responses.filter((r) => r.status === 201);
    const rejected = responses.filter((r) => r.status === 409);

    expect(created).toHaveLength(5);
    expect(rejected).toHaveLength(25);
    for (const errRes of rejected) {
      expect(errRes.body.error.code).toBe('INSUFFICIENT_STOCK');
    }

    const dbProduct = await pool.query<{
      stock_quantity: number;
      reserved_quantity: number;
    }>('SELECT stock_quantity, reserved_quantity FROM products WHERE id = $1', [
      productId,
    ]);
    expect(dbProduct.rows[0]?.stock_quantity).toBe(0);
    expect(dbProduct.rows[0]?.reserved_quantity).toBe(0);

    const dbConfirmed = await pool.query<{ total_qty: string }>(
      `SELECT COALESCE(SUM(oi.quantity), 0) AS total_qty
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE oi.product_id = $1 AND o.status = 'CONFIRMED'`,
      [productId],
    );
    expect(Number(dbConfirmed.rows[0]?.total_qty)).toBe(5);
  });

  it('avoids deadlocks when concurrent multi-item orders request SKUs in opposite order', async () => {
    const [resA, resB] = await Promise.all([
      request(app).post('/api/v1/products').send({
        sku: 'LOCK-ORDER-A',
        name: 'Component A',
        priceCents: 2500,
        stockQuantity: 10,
      }),
      request(app).post('/api/v1/products').send({
        sku: 'LOCK-ORDER-B',
        name: 'Component B',
        priceCents: 3500,
        stockQuantity: 10,
      }),
    ]);

    const idA = resA.body.data.id as string;
    const idB = resB.body.data.id as string;

    const requests = Array.from({ length: 20 }, (_, idx) => {
      const items =
        idx % 2 === 0
          ? [
              { productId: idA, quantity: 1 },
              { productId: idB, quantity: 1 },
            ]
          : [
              { productId: idB, quantity: 1 },
              { productId: idA, quantity: 1 },
            ];

      return request(app).post('/api/v1/orders').send({
        customerId: `cust-bundle-${idx}`,
        items,
      });
    });

    const responses = await Promise.all(requests);
    const serverErrors = responses.filter((r) => r.status >= 500);
    const succeeded = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);

    expect(serverErrors).toHaveLength(0);
    expect(succeeded).toHaveLength(10);
    expect(conflicts).toHaveLength(10);

    const stockRes = await pool.query<{ id: string; stock_quantity: number }>(
      'SELECT id, stock_quantity FROM products WHERE id = ANY($1::uuid[])',
      [[idA, idB]],
    );
    for (const row of stockRes.rows) {
      expect(row.stock_quantity).toBe(0);
    }
  });

  it('restores stock atomically on order cancellation and rejects double cancellation', async () => {
    const productRes = await request(app).post('/api/v1/products').send({
      sku: 'CANCEL-SKU-01',
      name: 'Ergonomic Trackball',
      priceCents: 8900,
      stockQuantity: 4,
    });
    const productId = productRes.body.data.id as string;

    const orderRes = await request(app).post('/api/v1/orders').send({
      customerId: 'cust-cancel-1',
      items: [{ productId, quantity: 3 }],
    });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.data.id as string;

    const afterOrder = await request(app).get(`/api/v1/products/${productId}`);
    expect(afterOrder.body.data.stockQuantity).toBe(1);

    const cancelRes = await request(app).post(`/api/v1/orders/${orderId}/cancel`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.status).toBe('CANCELLED');

    const afterCancel = await request(app).get(`/api/v1/products/${productId}`);
    expect(afterCancel.body.data.stockQuantity).toBe(4);

    const secondCancel = await request(app).post(`/api/v1/orders/${orderId}/cancel`);
    expect(secondCancel.status).toBe(409);
    expect(secondCancel.body.error.code).toBe('ORDER_ALREADY_CANCELLED');

    const finalCheck = await request(app).get(`/api/v1/products/${productId}`);
    expect(finalCheck.body.data.stockQuantity).toBe(4);
  });
});
