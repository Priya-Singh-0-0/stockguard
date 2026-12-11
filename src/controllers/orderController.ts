import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { IdempotentRequest } from '../middlewares/idempotency';
import { orderService } from '../services/orderService';

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

const createOrderBodySchema = z.object({
  customerId: z.string().trim().min(1).max(128),
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.number().int().min(1).max(10_000),
      }),
    )
    .min(1)
    .max(50),
});

const listOrdersQuerySchema = z.object({
  customerId: z.string().trim().min(1).max(128),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const orderController = {
  async create(
    req: IdempotentRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const body = createOrderBodySchema.parse(req.body);
      const order = await orderService.createOrder({
        ...body,
        idempotencyKey: req.idempotencyKey,
      });
      res.status(201).json({ data: order });
    } catch (err) {
      next(err);
    }
  },

  async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = uuidParamSchema.parse(req.params);
      const order = await orderService.getOrderById(id);
      res.status(200).json({ data: order });
    } catch (err) {
      next(err);
    }
  },

  async listByCustomer(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const { customerId, limit, offset } = listOrdersQuerySchema.parse(req.query);
      const orders = await orderService.listOrdersByCustomer(
        customerId,
        limit,
        offset,
      );
      res.status(200).json({ data: orders, pagination: { limit, offset } });
    } catch (err) {
      next(err);
    }
  },

  async cancel(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = uuidParamSchema.parse(req.params);
      const order = await orderService.cancelOrder(id);
      res.status(200).json({ data: order });
    } catch (err) {
      next(err);
    }
  },
};
