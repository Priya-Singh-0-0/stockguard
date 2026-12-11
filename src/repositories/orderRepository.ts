import { PoolClient } from 'pg';
import { pool } from '../config/postgres';

export type OrderStatus = 'PENDING' | 'CONFIRMED' | 'PAYMENT_FAILED' | 'CANCELLED';

export interface OrderItem {
  id: string;
  orderId: string;
  productId: string;
  quantity: number;
  unitPriceCents: number;
  createdAt: Date;
}

export interface Order {
  id: string;
  idempotencyKey: string | null;
  customerId: string;
  status: OrderStatus;
  totalCents: number;
  paymentReference: string | null;
  failureReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  items: OrderItem[];
}

export interface CreateOrderRecordInput {
  idempotencyKey?: string;
  customerId: string;
  status: OrderStatus;
  totalCents: number;
  items: Array<{
    productId: string;
    quantity: number;
    unitPriceCents: number;
  }>;
}

export interface LedgerEntryInput {
  productId: string;
  orderId: string | null;
  delta: number;
  reason: string;
}

interface OrderRow {
  id: string;
  idempotency_key: string | null;
  customer_id: string;
  status: OrderStatus;
  total_cents: number;
  payment_reference: string | null;
  failure_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

interface OrderItemRow {
  id: string;
  order_id: string;
  product_id: string;
  quantity: number;
  unit_price_cents: number;
  created_at: Date;
}

const ORDER_COLUMNS = `
  id, idempotency_key, customer_id, status, total_cents,
  payment_reference, failure_reason, created_at, updated_at
`;

const ORDER_ITEM_COLUMNS = `
  id, order_id, product_id, quantity, unit_price_cents, created_at
`;

function mapOrderItemRow(row: OrderItemRow): OrderItem {
  return {
    id: row.id,
    orderId: row.order_id,
    productId: row.product_id,
    quantity: row.quantity,
    unitPriceCents: row.unit_price_cents,
    createdAt: row.created_at,
  };
}

function mapOrderRow(row: OrderRow, items: OrderItem[]): Order {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    customerId: row.customer_id,
    status: row.status,
    totalCents: row.total_cents,
    paymentReference: row.payment_reference,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    items,
  };
}

export const orderRepository = {
  async createOrderWithItems(
    input: CreateOrderRecordInput,
    client: PoolClient,
  ): Promise<Order> {
    const orderRes = await client.query<OrderRow>(
      `INSERT INTO orders (idempotency_key, customer_id, status, total_cents)
       VALUES ($1, $2, $3, $4)
       RETURNING ${ORDER_COLUMNS}`,
      [input.idempotencyKey ?? null, input.customerId, input.status, input.totalCents],
    );
    const orderRow = orderRes.rows[0]!;

    const items: OrderItem[] = [];
    for (const item of input.items) {
      const itemRes = await client.query<OrderItemRow>(
        `INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4)
         RETURNING ${ORDER_ITEM_COLUMNS}`,
        [orderRow.id, item.productId, item.quantity, item.unitPriceCents],
      );
      items.push(mapOrderItemRow(itemRes.rows[0]!));
    }

    return mapOrderRow(orderRow, items);
  },

  async findById(
    id: string,
    client?: PoolClient,
    options: { forUpdate?: boolean } = {},
  ): Promise<Order | null> {
    const db = client ?? pool;
    const lockClause = options.forUpdate && client ? ' FOR UPDATE' : '';

    const orderRes = await db.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1${lockClause}`,
      [id],
    );
    const orderRow = orderRes.rows[0];
    if (!orderRow) {
      return null;
    }

    const itemsRes = await db.query<OrderItemRow>(
      `SELECT ${ORDER_ITEM_COLUMNS}
       FROM order_items
       WHERE order_id = $1
       ORDER BY product_id ASC`,
      [id],
    );

    return mapOrderRow(orderRow, itemsRes.rows.map(mapOrderItemRow));
  },

  async findByIdempotencyKey(
    idempotencyKey: string,
    client?: PoolClient,
  ): Promise<Order | null> {
    const db = client ?? pool;
    const orderRes = await db.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS}
       FROM orders
       WHERE idempotency_key = $1 AND status IN ('PENDING', 'CONFIRMED')`,
      [idempotencyKey],
    );
    const orderRow = orderRes.rows[0];
    if (!orderRow) {
      return null;
    }

    const itemsRes = await db.query<OrderItemRow>(
      `SELECT ${ORDER_ITEM_COLUMNS}
       FROM order_items
       WHERE order_id = $1
       ORDER BY product_id ASC`,
      [orderRow.id],
    );

    return mapOrderRow(orderRow, itemsRes.rows.map(mapOrderItemRow));
  },

  async findByCustomerId(
    customerId: string,
    limit = 50,
    offset = 0,
  ): Promise<Order[]> {
    const ordersRes = await pool.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS}
       FROM orders
       WHERE customer_id = $1
       ORDER BY created_at DESC, id ASC
       LIMIT $2 OFFSET $3`,
      [customerId, limit, offset],
    );

    if (ordersRes.rows.length === 0) {
      return [];
    }

    const orderIds = ordersRes.rows.map((r) => r.id);
    const itemsRes = await pool.query<OrderItemRow>(
      `SELECT ${ORDER_ITEM_COLUMNS}
       FROM order_items
       WHERE order_id = ANY($1::uuid[])
       ORDER BY product_id ASC`,
      [orderIds],
    );

    const itemsByOrderId = new Map<string, OrderItem[]>();
    for (const row of itemsRes.rows) {
      const existing = itemsByOrderId.get(row.order_id) ?? [];
      existing.push(mapOrderItemRow(row));
      itemsByOrderId.set(row.order_id, existing);
    }

    return ordersRes.rows.map((row) =>
      mapOrderRow(row, itemsByOrderId.get(row.id) ?? []),
    );
  },

  async updateStatus(
    orderId: string,
    status: OrderStatus,
    paymentReference: string | null,
    failureReason: string | null,
    client: PoolClient,
  ): Promise<Order | null> {
    const res = await client.query<OrderRow>(
      `UPDATE orders
       SET status = $2,
           payment_reference = COALESCE($3, payment_reference),
           failure_reason = $4,
           updated_at = NOW()
       WHERE id = $1
       RETURNING ${ORDER_COLUMNS}`,
      [orderId, status, paymentReference, failureReason],
    );
    const orderRow = res.rows[0];
    if (!orderRow) {
      return null;
    }

    const itemsRes = await client.query<OrderItemRow>(
      `SELECT ${ORDER_ITEM_COLUMNS}
       FROM order_items
       WHERE order_id = $1
       ORDER BY product_id ASC`,
      [orderId],
    );

    return mapOrderRow(orderRow, itemsRes.rows.map(mapOrderItemRow));
  },

  async recordInventoryLedger(
    entries: LedgerEntryInput[],
    client: PoolClient,
  ): Promise<void> {
    for (const entry of entries) {
      await client.query(
        `INSERT INTO inventory_ledger (product_id, order_id, delta, reason)
         VALUES ($1, $2, $3, $4)`,
        [entry.productId, entry.orderId, entry.delta, entry.reason],
      );
    }
  },
};
