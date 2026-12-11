import { logger } from '../config/env';
import { closePostgres, withTransaction } from '../config/postgres';

interface SeedProduct {
  sku: string;
  name: string;
  description: string;
  priceCents: number;
  stockQuantity: number;
}

const SAMPLE_PRODUCTS: SeedProduct[] = [
  {
    sku: 'KEYB-MECH-75',
    name: 'Tactile 75% Mechanical Keyboard',
    description: 'Hot-swappable aluminum gasket-mounted keyboard with PBT keycaps.',
    priceCents: 14900,
    stockQuantity: 50,
  },
  {
    sku: 'SSD-NVME-2TB',
    name: 'PCIe Gen4 NVMe SSD 2TB',
    description: 'High-endurance M.2 2280 solid state drive with 7000 MB/s read throughput.',
    priceCents: 16900,
    stockQuantity: 100,
  },
  {
    sku: 'DOCK-TB4-PRO',
    name: 'Thunderbolt 4 Workstation Dock',
    description: 'Dual 4K display output with 96W host charging and 2.5GbE port.',
    priceCents: 24900,
    stockQuantity: 30,
  },
  {
    sku: 'MON-27-4K-IPS',
    name: '27-inch 4K IPS Reference Monitor',
    description: 'Factory-calibrated 99% DCI-P3 display with USB-C upstream.',
    priceCents: 44900,
    stockQuantity: 15,
  },
];

export async function seedDatabase(): Promise<number> {
  let inserted = 0;

  await withTransaction(async (client) => {
    for (const item of SAMPLE_PRODUCTS) {
      const res = await client.query<{ id: string }>(
        `INSERT INTO products (sku, name, description, price_cents, stock_quantity)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (sku) DO NOTHING
         RETURNING id`,
        [item.sku, item.name, item.description, item.priceCents, item.stockQuantity],
      );

      if (res.rows[0]) {
        inserted += 1;
        await client.query(
          `INSERT INTO inventory_ledger (product_id, order_id, delta, reason)
           VALUES ($1, NULL, $2, 'INITIAL_SEED')`,
          [res.rows[0].id, item.stockQuantity],
        );
      }
    }
  });

  return inserted;
}

if (require.main === module) {
  seedDatabase()
    .then(async (count) => {
      logger.info({ insertedCount: count }, 'Database seed complete');
      await closePostgres();
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error({ err }, 'Database seed failed');
      await closePostgres();
      process.exit(1);
    });
}
