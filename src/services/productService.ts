import { logger } from '../config/env';
import { withTransaction } from '../config/postgres';
import { redis } from '../config/redis';
import { ConflictError, NotFoundError } from '../middlewares/errorHandler';
import { orderRepository } from '../repositories/orderRepository';
import {
  CreateProductInput,
  Product,
  productRepository,
} from '../repositories/productRepository';

const PRODUCT_CACHE_TTL_SEC = 60;

function cacheKey(id: string): string {
  return `product:${id}`;
}

function hydrateCachedProduct(raw: string): Product {
  const parsed = JSON.parse(raw) as Omit<Product, 'createdAt' | 'updatedAt'> & {
    createdAt: string;
    updatedAt: string;
  };
  return {
    ...parsed,
    createdAt: new Date(parsed.createdAt),
    updatedAt: new Date(parsed.updatedAt),
  };
}

export async function invalidateProductCache(productIds: string[]): Promise<void> {
  if (productIds.length === 0) {
    return;
  }
  const keys = [...new Set(productIds)].map(cacheKey);
  try {
    await redis.del(...keys);
  } catch (err) {
    logger.warn({ err, keys }, 'Failed to invalidate product cache in Redis');
  }
}

export const productService = {
  async listProducts(limit = 50, offset = 0): Promise<Product[]> {
    return productRepository.findAll(limit, offset);
  },

  async getProductById(id: string): Promise<Product> {
    const key = cacheKey(id);
    try {
      const cached = await redis.get(key);
      if (cached) {
        return hydrateCachedProduct(cached);
      }
    } catch (err) {
      logger.warn({ err, productId: id }, 'Redis product cache read failed; falling back to Postgres');
    }

    const product = await productRepository.findById(id);
    if (!product) {
      throw new NotFoundError(`Product ${id} not found`, 'PRODUCT_NOT_FOUND');
    }

    try {
      await redis.set(key, JSON.stringify(product), 'EX', PRODUCT_CACHE_TTL_SEC);
    } catch (err) {
      logger.warn({ err, productId: id }, 'Redis product cache write failed');
    }

    return product;
  },

  async createProduct(input: CreateProductInput): Promise<Product> {
    const existing = await productRepository.findBySku(input.sku);
    if (existing) {
      throw new ConflictError(
        `Product with SKU "${input.sku}" already exists`,
        'DUPLICATE_SKU',
      );
    }

    const created = await withTransaction(async (client) => {
      const product = await productRepository.create(input, client);
      if (product.stockQuantity > 0) {
        await orderRepository.recordInventoryLedger(
          [
            {
              productId: product.id,
              orderId: null,
              delta: product.stockQuantity,
              reason: 'PRODUCT_CREATED',
            },
          ],
          client,
        );
      }
      return product;
    });

    try {
      await redis.set(
        cacheKey(created.id),
        JSON.stringify(created),
        'EX',
        PRODUCT_CACHE_TTL_SEC,
      );
    } catch (err) {
      logger.warn({ err, productId: created.id }, 'Failed to warm product cache');
    }

    return created;
  },

  async restockProduct(id: string, quantity: number): Promise<Product> {
    const updated = await withTransaction(async (client) => {
      const product = await productRepository.restock(id, quantity, client);
      if (!product) {
        throw new NotFoundError(`Product ${id} not found`, 'PRODUCT_NOT_FOUND');
      }

      await orderRepository.recordInventoryLedger(
        [
          {
            productId: product.id,
            orderId: null,
            delta: quantity,
            reason: 'RESTOCK',
          },
        ],
        client,
      );
      return product;
    });

    await invalidateProductCache([id]);
    return updated;
  },
};
