import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const app = await buildApp(pool, config);
pool.on('error', (error) => app.log.error(error, 'idle database connection failed'));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => pool.end());
  });
}
await app.listen({ port: config.PORT, host: config.HOST });
