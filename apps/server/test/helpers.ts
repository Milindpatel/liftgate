import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createPool, migrate, type Pool } from '../src/db.js';

export const ADMIN_KEY = 'test-admin-key';
export const SDK_KEY = 'test-sdk-key';
const URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://liftgate:liftgate@localhost:5432/liftgate_test';

export interface Harness {
  app: FastifyInstance;
  pool: Pool;
  admin: <T = Record<string, unknown>>(
    method: 'GET' | 'POST',
    path: string,
    body?: object,
  ) => Promise<{ status: number; body: T }>;
  send: (batch: object) => Promise<{ status: number; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

/** Wipes the target schema, so it refuses to touch a database that is not named like a test one. */
export async function createHarness(): Promise<Harness> {
  if (!URL.endsWith('_test'))
    throw new Error('TEST_DATABASE_URL must name a database ending in _test');
  const pool = createPool(URL);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  // Two at once, as when several instances boot together: the advisory lock must serialize them.
  await Promise.all([migrate(pool), migrate(pool)]);
  const app = await buildApp(pool, { ADMIN_KEY, SDK_KEY, LOG_LEVEL: 'silent' });

  async function call(method: 'GET' | 'POST', url: string, key: string, payload?: object) {
    const response = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${key}` },
      ...(payload ? { payload } : {}),
    });
    return { status: response.statusCode, body: response.json() };
  }
  return {
    app,
    pool,
    admin: (method, path, body) => call(method, `/api${path}`, ADMIN_KEY, body),
    send: (batch) => call('POST', '/v1/ingest', SDK_KEY, batch),
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}

export async function seedCatalog({ admin }: Harness): Promise<void> {
  await admin('POST', '/layers', { key: 'default', name: 'Default' });
  const metrics = [
    { key: 'purchase', name: 'Purchase', eventName: 'purchase', aggregation: 'conversion' },
    { key: 'revenue', name: 'Revenue', eventName: 'purchase', aggregation: 'sum', cap: 100 },
    { key: 'views', name: 'Views', eventName: 'view', aggregation: 'count' },
  ];
  for (const metric of metrics) await admin('POST', '/metrics', metric);
}

export const experiment = (key: string, extra: object = {}) => ({
  key,
  name: key,
  hypothesis: 'It helps.',
  variants: [
    { key: 'control', name: 'Control', weight: 1, isControl: true },
    { key: 'treatment', name: 'Treatment', weight: 1, isControl: false },
  ],
  metrics: [
    { key: 'purchase', role: 'primary' },
    { key: 'revenue', role: 'secondary' },
    { key: 'views', role: 'secondary' },
  ],
  ...extra,
});

/** Starts an experiment and pretends it began `days` ago. */
export async function startBackdated(h: Harness, key: string, days = 10, extra: object = {}) {
  await h.admin('POST', '/experiments', experiment(key, extra));
  const { status, body } = await h.admin('POST', `/experiments/${key}/start`, {});
  if (status !== 200) throw new Error(JSON.stringify(body));
  await h.pool.query(
    `UPDATE experiments SET started_at = now() - make_interval(days => $2) WHERE key = $1`,
    [key, days],
  );
}

export const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
