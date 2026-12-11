import { Router } from 'express';
import { healthController } from '../controllers/healthController';
import { orderController } from '../controllers/orderController';
import { productController } from '../controllers/productController';
import { createIdempotencyMiddleware } from '../middlewares/idempotency';
import { createRateLimiter, RateLimiterOptions } from '../middlewares/rateLimiter';

export interface V1RouterOptions {
  rateLimit?: RateLimiterOptions;
  idempotencyRequired?: boolean;
}

export function createV1Router(options: V1RouterOptions = {}): Router {
  const router = Router();

  // Keep health probes unthrottled so load balancers and ECS target checks
  // continue succeeding under traffic spikes.
  router.get('/health/live', healthController.live);
  router.get('/health/ready', healthController.ready);

  const rateLimiter = createRateLimiter(options.rateLimit);
  const idempotency = createIdempotencyMiddleware({
    required: options.idempotencyRequired ?? false,
  });

  router.use(rateLimiter);

  router.get('/products', productController.list);
  router.post('/products', productController.create);
  router.get('/products/:id', productController.getById);
  router.patch('/products/:id/restock', productController.restock);

  router.get('/orders', orderController.listByCustomer);
  router.post('/orders', idempotency, orderController.create);
  router.get('/orders/:id', orderController.getById);
  router.post('/orders/:id/cancel', orderController.cancel);

  return router;
}
