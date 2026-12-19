import { setTimeout as sleep } from 'node:timers/promises';
import { processDirtyUnits } from './attribution.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL, 2);
pool.on('error', (error) => console.error('idle database connection failed:', error.message));

const shutdown = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => shutdown.abort());

console.log('Attribution worker started');
let failures = 0;
while (!shutdown.signal.aborted) {
  let wait = config.WORKER_POLL_MS;
  try {
    const processed = await processDirtyUnits(pool, config.WORKER_BATCH_SIZE);
    if (processed > 0) console.log(`Recomputed ${processed} units`);
    if (processed === config.WORKER_BATCH_SIZE) wait = 0;
    failures = 0;
  } catch (error) {
    failures++;
    wait = Math.min(30_000, 500 * 2 ** failures);
    console.error(`Batch failed, retrying in ${wait} ms:`, (error as Error).message);
  }
  if (wait > 0) await sleep(wait, undefined, { signal: shutdown.signal }).catch(() => {});
}
await pool.end();
