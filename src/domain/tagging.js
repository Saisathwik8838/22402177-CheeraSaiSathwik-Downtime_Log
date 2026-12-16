import { randomUUID } from 'node:crypto';
import { appendEvent, EVENT_TYPES } from './events.js';
import { latestPublishedVersion, validateTag } from './taxonomy.js';
import { rebuildAllocations, rebuildStopCurrent } from './projections.js';
import { parseInstant, toUtcIso } from '../lib/time.js';

/** Everything a tag needs to know about a stop, including its cell. */
export function getStopContext(db, stopId) {
  return (
    db
      .prepare(
        `SELECT s.*, m.cell_id, m.label AS machine_label
           FROM stops s JOIN machines m ON m.id = s.machine_id
          WHERE s.stop_id = ?`,
      )
      .get(stopId) ?? null
  );
}

function payloadOf(event) {
  try {
    return JSON.parse(event.payload_json) ?? {};
  } catch {
    return {};
  }
}

/**
 * One vote per human: a later revision replaces that actor's earlier tag, so
 * a conflict means two different people disagree - not one person changing
 * their mind (DESIGN.md D2).
 */
export function latestTagsByActor(db, stopId) {
  const rows = db
    .prepare(
      `SELECT * FROM events
        WHERE aggregate_type = 'stop' AND aggregate_id = ?
          AND type IN ('STOP_TAGGED', 'STOP_TAG_REVISED')
        ORDER BY id ASC`,
    )
    .all(stopId);

  const byActor = new Map();
  for (const event of rows) {
    byActor.set(event.actor_user_id ?? event.tablet_id ?? 'anonymous', event);
  }
  return [...byActor.values()];
}

/** Tags from other people that disagree with the code being written now. */
export function detectConflicts(db, stopId, actorUserId, code) {
  return latestTagsByActor(db, stopId)
    .filter((event) => (event.actor_user_id ?? null) !== (actorUserId ?? null))
    .filter((event) => {
      const other = payloadOf(event).code;
      return other && other !== code;
    })
    .map((event) => ({
      event_id: event.event_id,
      actor_user_id: event.actor_user_id,
      actor_role: event.actor_role,
      tablet_id: event.tablet_id,
      code: payloadOf(event).code,
      taxonomy_version: event.taxonomy_version,
      server_received_at_utc: event.server_received_at_utc,
    }));
}

/**
 * Record a tag. Missing conditional extras never block capture: the tag is
 * stored as provisional (`tagged_incomplete`) and surfaced for review (D1).
 */
export function applyTag(db, input) {
  const stop = getStopContext(db, input.stopId);
  if (!stop) {
    return { ok: false, statusCode: 404, error: 'not_found', message: `unknown stop ${input.stopId}` };
  }

  const version = Number.isInteger(input.taxonomyVersion)
    ? input.taxonomyVersion
    : latestPublishedVersion(db);

  const check = validateTag(db, {
    version,
    code: input.code,
    comment: input.comment,
    partNumber: input.partNumber,
    role: input.role,
  });

  if (!check.ok) {
    return {
      ok: false,
      statusCode: 422,
      error: 'invalid_tag',
      message: check.errors.join('; '),
      details: check.errors,
    };
  }

  const previous = latestTagsByActor(db, input.stopId).find(
    (event) => (event.actor_user_id ?? null) === (input.actor.id ?? null),
  );

  const conflicts = detectConflicts(db, input.stopId, input.actor.id, input.code);
  const clientRecordedAt = input.clientRecordedAt ?? toUtcIso(Date.now());
  const clientMs = parseInstant(clientRecordedAt);
  const clockSkewMs = clientMs === null ? null : Date.now() - clientMs;

  const eventId = input.eventId ?? randomUUID();

  const appended = appendEvent(db, {
    eventId,
    type: previous ? EVENT_TYPES.STOP_TAG_REVISED : EVENT_TYPES.STOP_TAGGED,
    aggregateType: 'stop',
    aggregateId: input.stopId,
    actorUserId: input.actor.id,
    actorRole: input.role,
    tabletId: input.tabletId ?? null,
    clientRecordedAt,
    clockSkewMs,
    taxonomyVersion: version,
    payload: {
      stop_id: input.stopId,
      code: input.code,
      comment: input.comment?.trim() || null,
      part_number: input.partNumber?.trim().toUpperCase() || null,
      provisional: !check.complete,
      warnings: check.warnings,
      ...(input.amendmentId ? { amendment_id: input.amendmentId } : {}),
    },
    supersedesEventId: previous?.event_id ?? null,
  });

  if (appended.status === 'duplicate') {
    return {
      ok: true,
      duplicate: true,
      event: appended.event,
      conflicts,
      provisional: false,
      warnings: [],
      current: db.prepare('SELECT * FROM stop_current WHERE stop_id = ?').get(input.stopId) ?? null,
    };
  }

  if (!input.deferProjects) {
    rebuildStopCurrent(db, input.stopId);
    rebuildAllocations(db);
  }

  const current = db.prepare('SELECT * FROM stop_current WHERE stop_id = ?').get(input.stopId) ?? null;

  return {
    ok: true,
    duplicate: false,
    event: appended.event,
    current,
    conflicts,
    provisional: !check.complete,
    warnings: check.warnings,
    rules: check.rules,
  };
}
