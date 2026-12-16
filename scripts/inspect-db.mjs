import { openDb } from '../src/db/index.js';
import { config } from '../src/config.js';
import { toIstIso, utcIsoToMs } from '../src/lib/time.js';
import { buildShiftReport } from '../src/domain/reports.js';

const db = openDb(config.dbPath);

console.log(`Database: ${config.dbPath}\n`);

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all();

console.log('Tables');
for (const { name } of tables) {
  const count = db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get().count;
  console.log(`  ${name.padEnd(22)} ${count}`);
}

console.log('\nTaxonomy v3 (top-level)');
for (const row of db.prepare("SELECT code, label FROM reason_codes WHERE version = 3 AND parent_code IS NULL ORDER BY sort_order").all()) {
  const children = db.prepare('SELECT COUNT(*) AS count FROM reason_codes WHERE version = 3 AND parent_code = ?').get(row.code).count;
  console.log(`  ${row.code.padEnd(16)} ${row.label} (${children} sub-reasons)`);
}

console.log('\nFeed stops');
for (const stop of db.prepare('SELECT s.*, sc.status AS tag_status FROM stops s LEFT JOIN stop_current sc ON sc.stop_id = s.stop_id ORDER BY s.start_utc').all()) {
  const start = toIstIso(utcIsoToMs(stop.start_utc));
  const end = stop.end_utc ? toIstIso(utcIsoToMs(stop.end_utc)) : 'OPEN';
  const minutes = stop.end_utc ? Math.round((utcIsoToMs(stop.end_utc) - utcIsoToMs(stop.start_utc)) / 60000) : null;
  console.log(
    `  ${stop.stop_id}  ${stop.machine_id}  ${start} -> ${end}  ${minutes === null ? '  ?' : String(minutes).padStart(3)} min  ${stop.is_blip ? 'blip ' : ''}${stop.tag_status ?? 'untagged'}`,
  );
}

console.log('\nShift allocation (prorated)');
for (const shift of db.prepare('SELECT * FROM shifts ORDER BY start_utc').all()) {
  const report = buildShiftReport(db, shift.id);
  console.log(
    `  ${shift.id}  ${report.totals.downtime_minutes} min  coverage ${report.totals.coverage_pct}%  stops ${report.totals.stop_count}  open ${report.totals.open_stop_count}`,
  );
}

db.close();
