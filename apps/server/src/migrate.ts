import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';

const pool = createPool(loadConfig().DATABASE_URL, 1);
const applied = await migrate(pool);
console.log(applied.length > 0 ? `Applied ${applied.join(', ')}` : 'Schema is up to date');
await pool.end();
