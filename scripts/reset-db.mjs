import { rmSync } from 'node:fs';
import { openDb } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { config } from '../src/config.js';

// A destructive reset is the only safe way to re-seed: the event log is
// append-only by trigger, so we replace the database file instead of deleting rows.
for (const suffix of ['', '-wal', '-shm']) {
  rmSync(`${config.dbPath}${suffix}`, { force: true });
}

const db = openDb(config.dbPath);
const summary = seedDatabase(db);

console.log(`Reset and seeded ${config.dbPath}`);
for (const [key, value] of Object.entries(summary)) {
  console.log(`  ${key.padEnd(18)} ${value}`);
}
db.close();
