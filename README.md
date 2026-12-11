# StockGuard OMS

![CI](https://github.com/Priya-Singh-0-0/stockguard/actions/workflows/ci.yml/badge.svg)

Fault-tolerant inventory and order management service built with Node.js 20, TypeScript (`strict: true`), PostgreSQL 16, and Redis 7. Designed to prevent inventory overselling under flash-sale concurrency, protect downstream payment gateways from cascading failures, and guarantee at-most-once order execution across network retries.

## Architecture Overview

```text
                         +-------------------------------+
                         |         Express.js API        |
                         |  X-Request-Id | Pino Logging  |
                         +---------------+---------------+
                                         |
                     +-------------------+-------------------+
                     |                                       |
                     v                                       v
        +------------+------------+             +------------+------------+
        |   Redis Rate Limiter    |             |  Health Probes (/live,  |
        |   (Atomic Lua Script)   |             |  /ready - unthrottled)  |
        +------------+------------+             +-------------------------+
                     |
                     v
        +------------+------------+
        |  Idempotency Middleware |
        |  SET NX + SHA-256 Hash  |
        +------------+------------+
                     |
                     v
        +------------+------------+       TX1: Lock sorted SKUs FOR UPDATE,
        |      Order Service      +-----> reserve stock, insert PENDING order
        +------------+------------+       (DB locks released before network I/O)
                     |
                     v
        +------------+------------+       CLOSED -> OPEN -> HALF_OPEN
        |     Payment Client      |       AbortController timeout + fast-fail
        |   (3-State Circuit      |
        |        Breaker)         |
        +------------+------------+
                     |
         +-----------+-----------+
         |                       |
   Payment OK              Decline / 503 / Timeout
         |                       |
         v                       v
  TX2: Commit reserved     TX2: Compensate reserved
  stock, mark CONFIRMED    stock, mark PAYMENT_FAILED,
  + invalidate Redis       append ledger + invalidate Redis
```

## Core Engineering Guarantees

### 1. Oversell Prevention Without Connection-Pool Starvation
- **Pessimistic Row-Level Locking:** Order reservation executes inside an explicit PostgreSQL ACID transaction (`BEGIN ... COMMIT`) using `SELECT ... FOR UPDATE` on `products`.
- **Deadlock Prevention via Canonical Lock Ordering:** `productRepository.lockProductsForUpdate` sorts requested `productId` UUIDs lexicographically before locking, eliminating circular-wait deadlocks when concurrent multi-item orders request overlapping SKUs in opposite order.
- **Two-Phase Reservation Around External I/O:** Rather than holding PostgreSQL row locks across an external payment HTTP request, Phase 1 reserves stock (`stock_quantity -= qty`, `reserved_quantity += qty`), inserts a `PENDING` order, and commits immediately. Phase 2 calls the payment gateway. Phase 3 either commits the reservation (`CONFIRMED`) or executes a compensating transaction returning reserved stock (`PAYMENT_FAILED`).
- **Storage-Engine Invariants:** `CHECK (stock_quantity >= 0)` and `CHECK (reserved_quantity >= 0)` constraints on `products` enforce non-negative inventory at the database layer.

### 2. Distributed Idempotency (Redis + PostgreSQL Defense-in-Depth)
- Clients supply `Idempotency-Key` on `POST /api/v1/orders`.
- Redis acquires an atomic lock (`SET ... EX ... NX`) storing a canonical SHA-256 digest of the HTTP method, path, and request body:
  - **Concurrent Duplicate:** Returns `409 Conflict` (`IDEMPOTENCY_IN_FLIGHT`) while the first request is still executing.
  - **Sequential Replay:** Returns the original status code and JSON body with header `Idempotency-Replayed: true`.
  - **Payload Mismatch:** Rejects key reuse with a modified body using `422 Unprocessable Entity` (`IDEMPOTENCY_PAYLOAD_MISMATCH`).
  - **Transient 5xx Failures:** Releases the Redis lock so clients can safely retry once downstream services recover.
- If Redis evicts keys or becomes unreachable, `orders.idempotency_key` (`UNIQUE`) provides durable deduplication in PostgreSQL.

### 3. Circuit Breaker & Fault Isolation
- `CircuitBreaker` implements a 3-state machine (`CLOSED`, `OPEN`, `HALF_OPEN`) with single-probe concurrency control in `HALF_OPEN` to avoid thundering-herd spikes against a recovering payment gateway.
- Upstream calls enforce `AbortController` timeouts (`PAYMENT_TIMEOUT_MS`).
- Business rejections (`402 Payment Declined`) compensate reserved inventory without incrementing infrastructure failure counters, whereas `5xx` errors and timeouts count toward `CIRCUIT_BREAKER_FAILURE_THRESHOLD`.

### 4. Atomic Rate Limiting & Cache-Aside Reads
- `rateLimiter.ts` executes an atomic Redis Lua script (`INCR` + `EXPIRE` on first hit) to prevent TTL-less orphan keys and fails open if Redis is unavailable.
- `productService.ts` caches single-product reads in Redis (`60s` TTL) and invalidates affected keys after stock mutations.

## Directory Layout

```text
stockguard-oms/
├── src/
│   ├── config/          # Zod-validated env, Pino logger, PG pool, Redis client
│   ├── db/              # Raw SQL migrations, runner, and idempotent seed script
│   ├── middlewares/     # Error handler, Redis idempotency, Lua rate limiter
│   ├── repositories/    # Parameterized PostgreSQL queries & row-locking primitives
│   ├── services/        # Circuit breaker, payment client, product & order orchestration
│   ├── controllers/     # Zod request validation & HTTP adapters
│   ├── routes/          # Versioned /api/v1 routing
│   ├── app.ts           # Express factory with request correlation & structured logs
│   └── server.ts        # HTTP entrypoint with SIGTERM/SIGINT graceful shutdown
├── tests/integration/   # Real Postgres + Redis concurrency, idempotency, resilience tests
├── infra/               # AWS ECS Fargate task definition & production compose
├── Dockerfile           # Multi-stage Alpine image running as non-root user
└── docker-compose.yml   # Local Postgres 16 + Redis 7 + app stack
```

## API Reference (`/api/v1`)

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/v1/health/live` | Liveness probe (unthrottled) |
| `GET` | `/api/v1/health/ready` | Readiness probe checking Postgres, Redis, and circuit state |
| `GET` | `/api/v1/products` | List products (`limit`, `offset`) |
| `POST` | `/api/v1/products` | Create product SKU with initial inventory |
| `GET` | `/api/v1/products/:id` | Fetch product (Redis cache-aside) |
| `PATCH` | `/api/v1/products/:id/restock` | Atomically increment stock and log to `inventory_ledger` |
| `POST` | `/api/v1/orders` | Place order (supports `Idempotency-Key` header) |
| `GET` | `/api/v1/orders?customerId=...` | List customer orders |
| `GET` | `/api/v1/orders/:id` | Fetch order with line items |
| `POST` | `/api/v1/orders/:id/cancel` | Cancel order and atomically restore inventory |

### Example Requests

Create a product:

```bash
curl -s -X POST http://localhost:3000/api/v1/products \
  -H "Content-Type: application/json" \
  -d '{
    "sku": "KEYB-MECH-75",
    "name": "Tactile 75% Mechanical Keyboard",
    "priceCents": 14900,
    "stockQuantity": 25
  }'
```

Place an idempotent order:

```bash
curl -s -X POST http://localhost:3000/api/v1/orders \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-req-9a8b7c" \
  -d '{
    "customerId": "cust-1042",
    "items": [
      { "productId": "<PRODUCT_UUID>", "quantity": 2 }
    ]
  }'
```

## Quick Demo Walkthrough

Start the full stack (PostgreSQL 16, Redis 7, migrations, sample SKU seed, and API server):

```bash
cp .env.example .env
make up
```

1. Verify dependency readiness and payment circuit breaker state:

```bash
curl -s http://localhost:3000/api/v1/health/ready
```

2. List pre-seeded SKUs and grab a `productId`:

```bash
curl -s http://localhost:3000/api/v1/products
```

3. Place an idempotent order and replay the exact request to observe `Idempotency-Replayed: true`:

```bash
curl -i -X POST http://localhost:3000/api/v1/orders \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-order-001" \
  -d '{
    "customerId": "cust-demo-1",
    "items": [{ "productId": "<PRODUCT_UUID>", "quantity": 2 }]
  }'

# Replay returns the cached order without deducting stock a second time:
curl -i -X POST http://localhost:3000/api/v1/orders \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-order-001" \
  -d '{
    "customerId": "cust-demo-1",
    "items": [{ "productId": "<PRODUCT_UUID>", "quantity": 2 }]
  }'
```

4. Cancel the order and confirm inventory is atomically restored:

```bash
curl -s -X POST http://localhost:3000/api/v1/orders/<ORDER_UUID>/cancel
```

## Local Setup & Verification

### Running with Docker Compose

```bash
cp .env.example .env
make up
```

### Running Locally Against Postgres 16 & Redis 7

```bash
cp .env.example .env
npm install
npm run migrate
npm run seed
npm run dev
```

### Build & Integration Test Suite

Integration tests execute real transactions, row locks, Lua scripts, and circuit transitions against PostgreSQL and Redis:

```bash
npm run typecheck
npm run build
npm run test:integration
```

## Cloud Deployment (`infra/`)

- [ecs-task-definition.json](./infra/ecs-task-definition.json): AWS ECS Fargate task definition (`awsvpc`, `512` CPU / `1024` MB memory) configured with AWS Secrets Manager injection for RDS PostgreSQL and ElastiCache Redis endpoints, CloudWatch Logs (`awslogs`), and readiness health checks.
- [docker-compose.prod.yml](./infra/docker-compose.prod.yml): Hardened single-node container specification (`read_only: true`, `no-new-privileges`, resource limits, and external managed database endpoints).
