import { withTransaction } from '../config/postgres';
import {
  ConflictError,
  InsufficientStockError,
  NotFoundError,
} from '../middlewares/errorHandler';
import { Order, orderRepository } from '../repositories/orderRepository';
import { productRepository } from '../repositories/productRepository';
import { paymentClient } from './paymentClient';
import { invalidateProductCache } from './productService';

export interface CreateOrderItemInput {
  productId: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: string;
  items: CreateOrderItemInput[];
  idempotencyKey?: string;
}

interface NormalizedItem {
  productId: string;
  quantity: number;
}

function normalizeItems(items: CreateOrderItemInput[]): NormalizedItem[] {
  const aggregated = new Map<string, number>();
  for (const item of items) {
    aggregated.set(
      item.productId,
      (aggregated.get(item.productId) ?? 0) + item.quantity,
    );
  }
  return [...aggregated.entries()]
    .map(([productId, quantity]) => ({ productId, quantity }))
    .sort((a, b) => a.productId.localeCompare(b.productId));
}

export const orderService = {
  async createOrder(input: CreateOrderInput): Promise<Order> {
    const items = normalizeItems(input.items);
    const productIds = items.map((i) => i.productId);

    // Phase 1 (TX1): Acquire row locks in deterministic order, reserve inventory,
    // and persist a PENDING order. Releasing locks before the external payment call
    // prevents slow downstream HTTP I/O from exhausting DB pool connections.
    const phase1 = await withTransaction(async (client) => {
      if (input.idempotencyKey) {
        const existing = await orderRepository.findByIdempotencyKey(
          input.idempotencyKey,
          client,
        );
        if (existing) {
          return { order: existing, alreadyProcessed: true };
        }
      }

      const lockedProducts = await productRepository.lockProductsForUpdate(
        productIds,
        client,
      );

      let totalCents = 0;
      const orderItems: Array<{
        productId: string;
        quantity: number;
        unitPriceCents: number;
      }> = [];

      for (const item of items) {
        const product = lockedProducts.get(item.productId);
        if (!product) {
          throw new NotFoundError(
            `Product ${item.productId} not found`,
            'PRODUCT_NOT_FOUND',
          );
        }

        if (product.stockQuantity < item.quantity) {
          throw new InsufficientStockError(
            `Insufficient stock for SKU ${product.sku}: requested ${item.quantity}, available ${product.stockQuantity}`,
            {
              productId: product.id,
              sku: product.sku,
              requested: item.quantity,
              available: product.stockQuantity,
            },
          );
        }

        totalCents += product.priceCents * item.quantity;
        orderItems.push({
          productId: product.id,
          quantity: item.quantity,
          unitPriceCents: product.priceCents,
        });
      }

      for (const item of items) {
        const reserved = await productRepository.reserveStock(
          item.productId,
          item.quantity,
          client,
        );
        if (!reserved) {
          throw new InsufficientStockError(
            `Failed to reserve stock for product ${item.productId}`,
          );
        }
      }

      const pendingOrder = await orderRepository.createOrderWithItems(
        {
          idempotencyKey: input.idempotencyKey,
          customerId: input.customerId,
          status: 'PENDING',
          totalCents,
          items: orderItems,
        },
        client,
      );

      await orderRepository.recordInventoryLedger(
        items.map((item) => ({
          productId: item.productId,
          orderId: pendingOrder.id,
          delta: -item.quantity,
          reason: 'ORDER_RESERVATION',
        })),
        client,
      );

      return { order: pendingOrder, alreadyProcessed: false };
    });

    if (phase1.alreadyProcessed) {
      return phase1.order;
    }

    const pendingOrder = phase1.order;

    // Phase 2: Invoke external payment gateway behind timeout + circuit breaker.
    try {
      const paymentResult = await paymentClient.charge({
        orderId: pendingOrder.id,
        customerId: input.customerId,
        amountCents: pendingOrder.totalCents,
      });

      // Phase 3a (TX2 - Success): Finalize reserved stock and confirm order.
      const confirmedOrder = await withTransaction(async (client) => {
        await productRepository.lockProductsForUpdate(productIds, client);
        for (const item of items) {
          await productRepository.commitReservedStock(
            item.productId,
            item.quantity,
            client,
          );
        }
        return orderRepository.updateStatus(
          pendingOrder.id,
          'CONFIRMED',
          paymentResult.paymentReference,
          null,
          client,
        );
      });

      await invalidateProductCache(productIds);
      return confirmedOrder!;
    } catch (err) {
      const failureReason =
        err instanceof Error ? err.message : 'Payment processing failed';

      // Phase 3b (TX2 - Compensation): Return reserved stock so circuit trips,
      // timeouts, or card declines never leak inventory.
      await withTransaction(async (client) => {
        await productRepository.lockProductsForUpdate(productIds, client);
        for (const item of items) {
          await productRepository.releaseReservedStock(
            item.productId,
            item.quantity,
            client,
          );
        }
        await orderRepository.updateStatus(
          pendingOrder.id,
          'PAYMENT_FAILED',
          null,
          failureReason,
          client,
        );
        await orderRepository.recordInventoryLedger(
          items.map((item) => ({
            productId: item.productId,
            orderId: pendingOrder.id,
            delta: item.quantity,
            reason: 'PAYMENT_COMPENSATION',
          })),
          client,
        );
      });

      await invalidateProductCache(productIds);
      throw err;
    }
  },

  async getOrderById(id: string): Promise<Order> {
    const order = await orderRepository.findById(id);
    if (!order) {
      throw new NotFoundError(`Order ${id} not found`, 'ORDER_NOT_FOUND');
    }
    return order;
  },

  async listOrdersByCustomer(
    customerId: string,
    limit = 50,
    offset = 0,
  ): Promise<Order[]> {
    return orderRepository.findByCustomerId(customerId, limit, offset);
  },

  async cancelOrder(orderId: string): Promise<Order> {
    const affectedProductIds: string[] = [];

    const cancelled = await withTransaction(async (client) => {
      const order = await orderRepository.findById(orderId, client, {
        forUpdate: true,
      });
      if (!order) {
        throw new NotFoundError(`Order ${orderId} not found`, 'ORDER_NOT_FOUND');
      }

      if (order.status === 'CANCELLED') {
        throw new ConflictError(
          `Order ${orderId} is already cancelled`,
          'ORDER_ALREADY_CANCELLED',
        );
      }

      if (order.status === 'PAYMENT_FAILED') {
        throw new ConflictError(
          `Order ${orderId} failed payment and already released its inventory`,
          'INVALID_ORDER_STATE',
        );
      }

      const productIds = order.items.map((item) => item.productId).sort();
      affectedProductIds.push(...productIds);
      await productRepository.lockProductsForUpdate(productIds, client);

      for (const item of order.items) {
        if (order.status === 'CONFIRMED') {
          await productRepository.restock(item.productId, item.quantity, client);
        } else {
          await productRepository.releaseReservedStock(
            item.productId,
            item.quantity,
            client,
          );
        }
      }

      await orderRepository.recordInventoryLedger(
        order.items.map((item) => ({
          productId: item.productId,
          orderId: order.id,
          delta: item.quantity,
          reason: 'ORDER_CANCELLATION',
        })),
        client,
      );

      return orderRepository.updateStatus(
        order.id,
        'CANCELLED',
        null,
        'Cancelled by request',
        client,
      );
    });

    await invalidateProductCache(affectedProductIds);
    return cancelled!;
  },
};
