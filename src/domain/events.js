import { chainHash } from '../lib/hash.js';
import { toUtcIso } from '../lib/time.js';

export const EVENT_TYPES = Object.freeze({
  STOP_TAGGED: 'STOP_TAGGED',
  STOP_TAG_REVISED: 'STOP_TAG_REVISED',
  STOP_SPLIT: 'STOP_SPLIT',
  STOP_MERGED: 'STOP_MERGED',
  CONFLICT_RESOLVED: 'CONFLICT_RESOLVED',
  SHIFT_SIGNED_OFF: 'SHIFT_SIGNED_OFF',
  AMENDMENT_APPLIED: 'AMENDMENT_APPLIED',
  TAXONOMY_MAPPED: 'TAXONOMY_MAPPED',
  FEED_STOP_CLOSED: 'FEED_STOP_CLOSED',
});

function hashPayload(row) {
  return [
    row.event_id,
    row.type,
    row.aggregate_type,
    row.aggregate_id,
    row.actor_user_id,
    row.actor_role,
    row.tablet_id,
    row.client_recorded_at,
    row.server_received_at_utc,
    row.taxonomy_version,
    row.payload_json,
    row.supersedes_event_id,
  ];
}

/**
 * Append one event to the hash chain. Idempotent on event_id: a retried sync
 * batch can never duplicate a tag (DESIGN.md section 2).
 */
export function appendEvent(db, input) {
  const existing = db
    .prepare('SELECT * FROM events WHERE event_id = ?')
    .get(input.eventId);
  if (existing) return { status: 'duplicate', event: existing };

  const prev = db.prepare('SELECT hash FROM events ORDER BY id DESC LIMIT 1').get();
  const prevHash = prev?.hash ?? null;

  const row = {
    event_id: input.eventId,
    type: input.type,
    aggregate_type: input.aggregateType,
    aggregate_id: input.aggregateId,
    actor_user_id: input.actorUserId ?? null,
    actor_role: input.actorRole ?? null,
    tablet_id: input.tabletId ?? null,
    client_recorded_at: input.clientRecordedAt ?? null,
    server_received_at_utc: input.serverReceivedAt ?? toUtcIso(Date.now()),
    taxonomy_version: input.taxonomyVersion ?? null,
    payload_json: JSON.stringify(input.payload ?? {}),
    supersedes_event_id: input.supersedesEventId ?? null,
  };

  row.prev_hash = prevHash;
  row.hash = chainHash(prevHash, hashPayload(row));

  db.prepare(
    `INSERT INTO events (
       event_id, type, aggregate_type, aggregate_id, actor_user_id, actor_role,
       tablet_id, client_recorded_at, clock_skew_ms, server_received_at_utc,
       taxonomy_version, payload_json, supersedes_event_id, prev_hash, hash
     ) VALUES (
       @event_id, @type, @aggregate_type, @aggregate_id, @actor_user_id, @actor_role,
       @tablet_id, @client_recorded_at, @clock_skew_ms, @server_received_at_utc,
       @taxonomy_version, @payload_json, @supersedes_event_id, @prev_hash, @hash
     )`,
  ).run({
    ...row,
    clock_skew_ms: input.clockSkewMs ?? null,
  });

  return { status: 'accepted', event: row };
}

export function listEvents(db, { aggregateType, aggregateId, type, limit = 200 } = {}) {
  const clauses = [];
  const params = {};
  if (aggregateType) { clauses.push('aggregate_type = @aggregateType'); params.aggregateType = aggregateType; }
  if (aggregateId) { clauses.push('aggregate_id = @aggregateId'); params.aggregateId = aggregateId; }
  if (type) { clauses.push('type = @type'); params.type = type; }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM events ${where} ORDER BY id DESC LIMIT @limit`)
    .all({ ...params, limit });
}

/** Recompute the whole chain; any tampering shows up as the first bad link. */
export function verifyChain(db) {
  const rows = db.prepare('SELECT * FROM events ORDER BY id ASC').all();
  let prevHash = null;

  for (const row of rows) {
    const expected = chainHash(prevHash, hashPayload(row));
    if (row.prev_hash !== prevHash || row.hash !== expected) {
      return {
        ok: false,
        checked: rows.length,
        broken_at: { id: row.id, event_id: row.event_id, type: row.type },
      };
    }
    prevHash = row.hash;
  }

  return { ok: true, checked: rows.length, head: prevHash };
}
