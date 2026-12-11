import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { productService } from '../services/productService';

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const createProductBodySchema = z.object({
  sku: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(255),
  description: z.string().max(2000).optional(),
  priceCents: z.number().int().min(0),
  stockQuantity: z.number().int().min(0),
});

const restockBodySchema = z.object({
  quantity: z.number().int().min(1).max(1_000_000),
});

export const productController = {
  async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { limit, offset } = paginationQuerySchema.parse(req.query);
      const products = await productService.listProducts(limit, offset);
      res.status(200).json({ data: products, pagination: { limit, offset } });
    } catch (err) {
      next(err);
    }
  },

  async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = uuidParamSchema.parse(req.params);
      const product = await productService.getProductById(id);
      res.status(200).json({ data: product });
    } catch (err) {
      next(err);
    }
  },

  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = createProductBodySchema.parse(req.body);
      const product = await productService.createProduct(body);
      res.status(201).json({ data: product });
    } catch (err) {
      next(err);
    }
  },

  async restock(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = uuidParamSchema.parse(req.params);
      const { quantity } = restockBodySchema.parse(req.body);
      const product = await productService.restockProduct(id, quantity);
      res.status(200).json({ data: product });
    } catch (err) {
      next(err);
    }
  },
};
