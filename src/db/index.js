import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const schemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schema.sql');

/**
 * Open (or create) the SQLite database and make sure the schema is applied.
 * WAL keeps readers non-blocking while the sync endpoint writes.
 */
export function openDb(dbPath) {
  mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');

  db.exec(readFileSync(schemaPath, 'utf8'));
  return db;
}

export function dbExists(dbPath) {
  return existsSync(dbPath);
}
