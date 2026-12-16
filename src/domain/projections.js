import { config } from '../config.js';
import { isBlip, shiftWindow, sliceIntervalAcrossShifts, toUtcIso, utcIsoToMs } from '../lib/time.js';
import { validateTag } from './taxonomy.js';

/**
 * Projections are rebuildable caches over the event log. Nothing here is a
 * source of truth except `stops` (machine feed) and `events` (human actions).
 */

function parsePayload(row) {
  try {
    return JSON.parse(row.payload_json) ?? {};
  } catch {
    return {};
  }
}

/** Recompute one stop's current tag state from its STOP_TAGGED events (D2). */
export function rebuildStopCurrent(db, stopId) {
  const stop = db.prepare('SELECT * FROM stops WHERE stop_id = ?').get(stopId);
  if (!stop) return null;

  const tagEvents = db
    .prepare(
      `SELECT * FROM events
        WHERE aggregate_type = 'stop' AND aggregate_id = ?
          AND type IN ('STOP_TAGGED', 'STOP_TAG_REVISED')
        ORDER BY id ASC`,
    )
    .all(stopId);

  // A supervisor amendment outranks ordinary tags: it is the explicit,
  // audited correction, so it becomes the single effective vote (DESIGN.md D3).
  const amendmentEvents = tagEvents.filter((event) => Boolean(parsePayload(event).amendment_id));
  const effectiveEvents = amendmentEvents.length
    ? [amendmentEvents[amendmentEvents.length - 1]]
    : tagEvents;

  // One vote per human: a later revision replaces that actor's earlier tag.
  const latestByActor = new Map();
  for (const event of effectiveEvents) {
    const actorKey = event.actor_user_id ?? event.tablet_id ?? 'anonymous';
    latestByActor.set(actorKey, event);
  }
  const latest = [...latestByActor.values()].sort((a, b) => {
    if (a.server_received_at_utc !== b.server_received_at_utc) {
      return a.server_received_at_utc < b.server_received_at_utc ? -1 : 1;
    }
    return a.id - b.id;
  });

  const distinctCodes = new Set(latest.map((e) => parsePayload(e).code).filter(Boolean));
  const primary = latest[0] ?? null;

  let status = 'untagged';
  let reasonCode = null;
  let taxonomyVersion = null;
  let lastEventId = null;
  let taggedBy = null;
  let taggedAt = null;
  let tabletId = null;

  if (primary) {
    const payload = parsePayload(primary);
    reasonCode = payload.code ?? null;
    taxonomyVersion = primary.taxonomy_version;
    lastEventId = primary.event_id;
    taggedBy = primary.actor_user_id;
    taggedAt = primary.client_recorded_at ?? primary.server_received_at_utc;
    tabletId = primary.tablet_id;

    if (distinctCodes.size > 1) {
      status = 'conflict';
    } else {
      const check = validateTag(db, {
        version: taxonomyVersion,
        code: reasonCode,
        comment: payload.comment,
        partNumber: payload.part_number,
        role: primary.actor_role,
      });
      status = check.ok && check.complete ? 'tagged' : 'tagged_incomplete';
    }
  }

  // An open stop is reported as open regardless of its tag: its duration is unknown.
  // A supervisor split makes the segment reasons authoritative and resolves any
  // earlier stop-level conflict by explicit, audited action.
  const activeSegments = db
    .prepare(
      'SELECT reason_code, taxonomy_version FROM stop_segments WHERE stop_id = ? AND superseded_by IS NULL',
    )
    .all(stopId);

  if (stop.status !== 'open' && activeSegments.length > 0 && activeSegments.every((s) => s.reason_code)) {
    const segmentCodes = new Set(activeSegments.map((s) => s.reason_code));
    status = 'tagged';
    reasonCode = segmentCodes.size === 1 ? [...segmentCodes][0] : null;
    taxonomyVersion = activeSegments[0].taxonomy_version ?? taxonomyVersion;
  }

  if (stop.status === 'open') status = 'open';

  db.prepare(
    `INSERT INTO stop_current (
       stop_id, status, reason_code, taxonomy_version, last_event_id,
       tagged_by, tagged_at_utc, tablet_id, tag_count, updated_at_utc
     ) VALUES (
       @stop_id, @status, @reason_code, @taxonomy_version, @last_event_id,
       @tagged_by, @tagged_at_utc, @tablet_id, @tag_count, @updated_at_utc
     )
     ON CONFLICT(stop_id) DO UPDATE SET
       status = excluded.status,
       reason_code = excluded.reason_code,
       taxonomy_version = excluded.taxonomy_version,
       last_event_id = excluded.last_event_id,
       tagged_by = excluded.tagged_by,
       tagged_at_utc = excluded.tagged_at_utc,
       tablet_id = excluded.tablet_id,
       tag_count = excluded.tag_count,
       updated_at_utc = excluded.updated_at_utc`,
  ).run({
    stop_id: stopId,
    status,
    reason_code: reasonCode,
    taxonomy_version: taxonomyVersion,
    last_event_id: lastEventId,
    tagged_by: taggedBy,
    tagged_at_utc: taggedAt,
    tablet_id: tabletId,
    tag_count: tagEvents.length,
    updated_at_utc: toUtcIso(Date.now()),
  });

  return db.prepare('SELECT * FROM stop_current WHERE stop_id = ?').get(stopId);
}

/** Feed-side flags: open vs closed, and the sub-minute blip flag. */
export function refreshStopFlags(db, stopId) {
  const stop = db.prepare('SELECT * FROM stops WHERE stop_id = ?').get(stopId);
  if (!stop) return null;

  const startMs = utcIsoToMs(stop.start_utc);
  const endMs = stop.end_utc ? utcIsoToMs(stop.end_utc) : null;
  const blip = endMs !== null && isBlip(startMs, endMs, config.blipThresholdSeconds) ? 1 : 0;

  db.prepare(
    `UPDATE stops
        SET is_blip = @is_blip,
            status = CASE WHEN status = 'merged' THEN 'merged' ELSE @status END,
            updated_at_utc = @updated_at_utc
      WHERE stop_id = @stop_id`,
  ).run({
    stop_id: stopId,
    is_blip: blip,
    status: endMs === null ? 'open' : 'closed',
    updated_at_utc: toUtcIso(Date.now()),
  });

  return rebuildStopCurrent(db, stopId);
}

export function ensureShift(db, window) {
  db.prepare(
    `INSERT INTO shifts (id, plant_id, business_date, shift_code, start_utc, end_utc)
     VALUES (@id, @plant_id, @business_date, @shift_code, @start_utc, @end_utc)
     ON CONFLICT(id) DO NOTHING`,
  ).run({
    id: window.id,
    plant_id: window.plantId ?? 'UNIT-2',
    business_date: window.businessDate,
    shift_code: window.shiftCode,
    start_utc: window.startUtc,
    end_utc: window.endUtc,
  });
}

/**
 * Prorate every closed stop (or split segment) across the shifts its minutes
 * actually fall in (DESIGN.md D4). Rebuilt from scratch - cheap at this scale
 * and impossible to drift.
 */
export function rebuildAllocations(db) {
  db.prepare('DELETE FROM shift_alloc').run();

  const stops = db
    .prepare("SELECT * FROM stops WHERE end_utc IS NOT NULL AND status <> 'merged'")
    .all();
  const segmentsFor = db.prepare(
    'SELECT * FROM stop_segments WHERE stop_id = ? AND superseded_by IS NULL ORDER BY start_utc',
  );
  const currentFor = db.prepare('SELECT * FROM stop_current WHERE stop_id = ?');
  const plantFor = db.prepare(
    `SELECT c.plant_id FROM machines m JOIN cells c ON c.id = m.cell_id WHERE m.id = ?`,
  );

  const insert = db.prepare(
    `INSERT INTO shift_alloc (shift_id, stop_id, segment_id, minutes, reason_code, taxonomy_version)
     VALUES (@shift_id, @stop_id, @segment_id, @minutes, @reason_code, @taxonomy_version)
     ON CONFLICT(shift_id, stop_id, segment_id) DO UPDATE SET
       minutes = excluded.minutes,
       reason_code = excluded.reason_code,
       taxonomy_version = excluded.taxonomy_version`,
  );

  for (const stop of stops) {
    const startMs = utcIsoToMs(stop.start_utc);
    const endMs = utcIsoToMs(stop.end_utc);
    if (endMs <= startMs) continue;

    const current = currentFor.get(stop.stop_id);
    const segments = segmentsFor.all(stop.stop_id);
    const plantId = plantFor.get(stop.machine_id)?.plant_id ?? 'UNIT-2';

    // Conflicts and untagged stops still consume machine minutes; they just get
    // no reason code, which is exactly what the coverage metric measures.
    const attributable =
      current &&
      (current.status === 'tagged' || current.status === 'tagged_incomplete') &&
      current.reason_code
        ? { code: current.reason_code, version: current.taxonomy_version }
        : null;

    const pieces = segments.length
      ? segments
      : [
          {
            segment_id: stop.stop_id,
            start_utc: stop.start_utc,
            end_utc: stop.end_utc,
            reason_code: null,
            taxonomy_version: null,
          },
        ];

    for (const piece of pieces) {
      const pieceStart = utcIsoToMs(piece.start_utc);
      const pieceEnd = utcIsoToMs(piece.end_utc);
      if (!Number.isFinite(pieceStart) || !Number.isFinite(pieceEnd) || pieceEnd <= pieceStart) continue;

      const reasonCode = piece.reason_code ?? attributable?.code ?? null;
      const version = piece.reason_code
        ? piece.taxonomy_version
        : attributable?.version ?? null;

      for (const slice of sliceIntervalAcrossShifts(pieceStart, pieceEnd)) {
        ensureShift(db, {
          ...shiftWindow(slice.businessDate, slice.shiftCode),
          plantId,
        });
        insert.run({
          shift_id: slice.shiftId,
          stop_id: stop.stop_id,
          segment_id: piece.segment_id,
          minutes: slice.minutes,
          reason_code: reasonCode,
          taxonomy_version: version,
        });
      }
    }
  }
}

/** Full projection refresh - safe to call after any feed or event write. */
export function refreshDerived(db) {
  const stopIds = db.prepare('SELECT stop_id FROM stops').all();
  const tx = db.transaction(() => {
    for (const { stop_id } of stopIds) rebuildStopCurrent(db, stop_id);
    rebuildAllocations(db);
  });
  tx();
}

export function getStopDetail(db, stopId) {
  const stop = db
    .prepare(
      `SELECT s.*, m.cell_id, m.label AS machine_label
         FROM stops s JOIN machines m ON m.id = s.machine_id
        WHERE s.stop_id = ?`,
    )
    .get(stopId);
  if (!stop) return null;

  const current = db.prepare('SELECT * FROM stop_current WHERE stop_id = ?').get(stopId) ?? null;
  const segments = db
    .prepare('SELECT * FROM stop_segments WHERE stop_id = ? AND superseded_by IS NULL ORDER BY start_utc')
    .all(stopId);
  const supersededSegments = db
    .prepare('SELECT * FROM stop_segments WHERE stop_id = ? AND superseded_by IS NOT NULL ORDER BY start_utc')
    .all(stopId);
  const tags = db
    .prepare(
      `SELECT event_id, type, actor_user_id, actor_role, tablet_id, client_recorded_at,
              server_received_at_utc, taxonomy_version, payload_json
         FROM events
        WHERE aggregate_type = 'stop' AND aggregate_id = ?
          AND type IN ('STOP_TAGGED', 'STOP_TAG_REVISED')
        ORDER BY id ASC`,
    )
    .all(stopId)
    .map((e) => ({ ...e, payload: parsePayload(e) }));

  return { ...stop, current, segments, superseded_segments: supersededSegments, tags };
}
