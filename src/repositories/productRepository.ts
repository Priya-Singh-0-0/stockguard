import { PoolClient } from 'pg';
import { pool } from '../config/postgres';

export interface Product {
  id: string;
  sku: string;
  name: string;
  description: string;
  priceCents: number;
  stockQuantity: number;
  reservedQuantity: number;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateProductInput {
  sku: string;
  name: string;
  description?: string;
  priceCents: number;
  stockQuantity: number;
}

interface ProductRow {
  id: string;
  sku: string;
  name: string;
  description: string;
  price_cents: number;
  stock_quantity: number;
  reserved_quantity: number;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const PRODUCT_COLUMNS = `
  id, sku, name, description, price_cents, stock_quantity,
  reserved_quantity, version, created_at, updated_at
`;

function mapProductRow(row: ProductRow): Product {
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    description: row.description,
    priceCents: row.price_cents,
    stockQuantity: row.stock_quantity,
    reservedQuantity: row.reserved_quantity,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const productRepository = {
  async findAll(limit = 50, offset = 0): Promise<Product[]> {
    const res = await pool.query<ProductRow>(
      `SELECT ${PRODUCT_COLUMNS}
       FROM products
       ORDER BY created_at DESC, id ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    return res.rows.map(mapProductRow);
  },

  async findById(id: string, client?: PoolClient): Promise<Product | null> {
    const db = client ?? pool;
    const res = await db.query<ProductRow>(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapProductRow(res.rows[0]) : null;
  },

  async findBySku(sku: string, client?: PoolClient): Promise<Product | null> {
    const db = client ?? pool;
    const res = await db.query<ProductRow>(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE sku = $1`,
      [sku],
    );
    return res.rows[0] ? mapProductRow(res.rows[0]) : null;
  },

  async create(input: CreateProductInput, client?: PoolClient): Promise<Product> {
    const db = client ?? pool;
    const res = await db.query<ProductRow>(
      `INSERT INTO products (sku, name, description, price_cents, stock_quantity)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${PRODUCT_COLUMNS}`,
      [
        input.sku,
        input.name,
        input.description ?? '',
        input.priceCents,
        input.stockQuantity,
      ],
    );
    return mapProductRow(res.rows[0]!);
  },

  /**
   * Acquires pessimistic row locks in deterministic ascending UUID order.
   * Sorting productIds prevents circular-wait deadlocks when concurrent multi-item
   * orders request the same SKUs in opposite sequences.
   */
  async lockProductsForUpdate(
    productIds: string[],
    client: PoolClient,
  ): Promise<Map<string, Product>> {
    const sortedIds = [...new Set(productIds)].sort();
    if (sortedIds.length === 0) {
      return new Map();
    }

    const res = await client.query<ProductRow>(
      `SELECT ${PRODUCT_COLUMNS}
       FROM products
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [sortedIds],
    );

    const locked = new Map<string, Product>();
    for (const row of res.rows) {
      locked.set(row.id, mapProductRow(row));
    }
    return locked;
  },

  async reserveStock(
    productId: string,
    quantity: number,
    client: PoolClient,
  ): Promise<Product | null> {
    const res = await client.query<ProductRow>(
      `UPDATE products
       SET stock_quantity = stock_quantity - $2,
           reserved_quantity = reserved_quantity + $2,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1 AND stock_quantity >= $2
       RETURNING ${PRODUCT_COLUMNS}`,
      [productId, quantity],
    );
    return res.rows[0] ? mapProductRow(res.rows[0]) : null;
  },

  async commitReservedStock(
    productId: string,
    quantity: number,
    client: PoolClient,
  ): Promise<Product | null> {
    const res = await client.query<ProductRow>(
      `UPDATE products
       SET reserved_quantity = reserved_quantity - $2,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1 AND reserved_quantity >= $2
       RETURNING ${PRODUCT_COLUMNS}`,
      [productId, quantity],
    );
    return res.rows[0] ? mapProductRow(res.rows[0]) : null;
  },

  async releaseReservedStock(
    productId: string,
    quantity: number,
    client: PoolClient,
  ): Promise<Product | null> {
    const res = await client.query<ProductRow>(
      `UPDATE products
       SET stock_quantity = stock_quantity + $2,
           reserved_quantity = reserved_quantity - $2,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1 AND reserved_quantity >= $2
       RETURNING ${PRODUCT_COLUMNS}`,
      [productId, quantity],
    );
    return res.rows[0] ? mapProductRow(res.rows[0]) : null;
  },

  async restock(
    productId: string,
    quantity: number,
    client: PoolClient,
  ): Promise<Product | null> {
    const res = await client.query<ProductRow>(
      `UPDATE products
       SET stock_quantity = stock_quantity + $2,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1
       RETURNING ${PRODUCT_COLUMNS}`,
      [productId, quantity],
    );
    return res.rows[0] ? mapProductRow(res.rows[0]) : null;
  },
};
