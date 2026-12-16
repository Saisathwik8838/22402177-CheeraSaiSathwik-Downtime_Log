import { openDb } from '../src/db/index.js';
import { ensureSeeded, seedSummary } from '../src/db/seed.js';
import { config } from '../src/config.js';

const db = openDb(config.dbPath);
const state = ensureSeeded(db, console);

console.log(`Database: ${config.dbPath}`);
console.log(state.seeded ? 'Seeded from scratch.' : 'Already seeded, left untouched (use npm run db:reset to rebuild).');
for (const [key, value] of Object.entries(seedSummary(db))) {
  console.log(`  ${key.padEnd(18)} ${value}`);
}
db.close();
