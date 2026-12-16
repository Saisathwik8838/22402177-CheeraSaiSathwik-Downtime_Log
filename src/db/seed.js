import { canonicalJson, sha256 } from '../lib/hash.js';
import { hashPin } from '../lib/pins.js';
import { parseInstant, toUtcIso } from '../lib/time.js';
import { refreshDerived } from '../domain/projections.js';
import { PLANT, CELLS, USERS, TAXONOMY_V3, SAMPLE_STOPS } from './seed-data.js';

/** Flatten the nested seed structure into reason_codes rows. */
function flattenTaxonomy(taxonomy) {
  const rows = [];
  let order = 0;

  for (const parent of taxonomy.codes) {
    order += 10;
    rows.push({
      code: parent.code,
      parent_code: null,
      label: parent.label,
      group_label: parent.groupLabel ?? null,
      sort_order: order,
      requires_comment: parent.requiresComment ? 1 : 0,
      requires_part_number: parent.requiresPartNumber ? 1 : 0,
      supervisor_only: parent.supervisorOnly ? 1 : 0,
      retired: 0,
    });

    (parent.children ?? []).forEach((child, index) => {
      rows.push({
        code: child.code,
        parent_code: parent.code,
        label: child.label,
        group_label: child.groupLabel ?? null,
        sort_order: order + index + 1,
        requires_comment: child.requiresComment ? 1 : 0,
        requires_part_number: child.requiresPartNumber ? 1 : 0,
        supervisor_only: child.supervisorOnly ? 1 : 0,
        retired: 0,
      });
    });
  }

  return rows;
}

export function isSeeded(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM cells').get().count > 0;
}

/**
 * Auto-seed reference data, taxonomy and the sample feed. Runs once, inside a
 * transaction, when the database is empty. Idempotent by design.
 */
export function seedDatabase(db) {
  const reasonRows = flattenTaxonomy(TAXONOMY_V3);
  const nowUtc = toUtcIso(Date.now());

  const seed = db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO plants (id, name) VALUES (?, ?)').run(PLANT.id, PLANT.name);

    const insertCell = db.prepare(
      'INSERT OR IGNORE INTO cells (id, plant_id, name, sort_order) VALUES (?, ?, ?, ?)',
    );
    const insertMachine = db.prepare(
      'INSERT OR IGNORE INTO machines (id, cell_id, label) VALUES (?, ?, ?)',
    );
    const insertTablet = db.prepare(
      'INSERT OR IGNORE INTO tablets (id, cell_id, wifi_class) VALUES (?, ?, ?)',
    );

    CELLS.forEach((cell, index) => {
      insertCell.run(cell.id, PLANT.id, cell.name, index + 1);
      for (const machine of cell.machines) {
        insertMachine.run(machine, cell.id, machine);
      }
      insertTablet.run(cell.tablet, cell.id, cell.wifi);
    });

    const insertUser = db.prepare(
      'INSERT OR IGNORE INTO users (id, name, role, pin_hash) VALUES (?, ?, ?, ?)',
    );
    for (const user of USERS) {
      insertUser.run(user.id, user.name, user.role, hashPin(user.pin));
    }

    const effectiveAtUtc = toUtcIso(parseInstant(TAXONOMY_V3.effectiveAtIst));
    db.prepare(
      `INSERT OR IGNORE INTO taxonomy_versions
         (version, status, effective_at_utc, checksum, notes, created_at_utc)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      TAXONOMY_V3.version,
      TAXONOMY_V3.status,
      effectiveAtUtc,
      sha256(canonicalJson(reasonRows)),
      TAXONOMY_V3.notes,
      nowUtc,
    );

    const insertReason = db.prepare(
      `INSERT OR IGNORE INTO reason_codes
         (version, code, parent_code, label, group_label, sort_order,
          requires_comment, requires_part_number, supervisor_only, retired)
       VALUES (@version, @code, @parent_code, @label, @group_label, @sort_order,
               @requires_comment, @requires_part_number, @supervisor_only, @retired)`,
    );
    for (const row of reasonRows) {
      insertReason.run({ version: TAXONOMY_V3.version, ...row });
    }

    const insertStop = db.prepare(
      `INSERT OR IGNORE INTO stops
         (stop_id, machine_id, start_utc, end_utc, source, feed_seq,
          is_blip, status, ingested_at_utc, updated_at_utc)
       VALUES (@stop_id, @machine_id, @start_utc, @end_utc, 'seed', @feed_seq,
               0, @status, @now, @now)`,
    );

    SAMPLE_STOPS.forEach((stop, index) => {
      insertStop.run({
        stop_id: stop.stop_id,
        machine_id: stop.machine,
        start_utc: toUtcIso(parseInstant(stop.start)),
        end_utc: stop.end ? toUtcIso(parseInstant(stop.end)) : null,
        feed_seq: index + 1,
        status: stop.end ? 'closed' : 'open',
        now: nowUtc,
      });
    });

    db.prepare("INSERT INTO meta (key, value) VALUES ('seeded_at_utc', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(nowUtc);
    db.prepare("INSERT INTO meta (key, value) VALUES ('seed_version', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  });

  seed();
  // Build the projections once so the API is usable the moment seeding finishes.
  refreshDerived(db);
  return seedSummary(db);
}

export function ensureSeeded(db, logger = console) {
  if (isSeeded(db)) return { seeded: false, ...seedSummary(db) };
  seedDatabase(db);
  logger.info?.('database seeded with Unit-2 reference data, taxonomy v3 and sample feed stops');
  return { seeded: true, ...seedSummary(db) };
}

export function seedSummary(db) {
  const count = (table) => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  return {
    plants: count('plants'),
    cells: count('cells'),
    machines: count('machines'),
    tablets: count('tablets'),
    users: count('users'),
    taxonomy_versions: count('taxonomy_versions'),
    reason_codes: count('reason_codes'),
    stops: count('stops'),
    open_stops: db.prepare('SELECT COUNT(*) AS count FROM stops WHERE end_utc IS NULL').get().count,
  };
}
