import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { appendEvent, EVENT_TYPES } from '../domain/events.js';
import { getStopContext, applyTag, latestTagsByActor } from '../domain/tagging.js';
import { ensureShift, getStopDetail, refreshDerived, rebuildAllocations, rebuildStopCurrent } from '../domain/projections.js';
import { isKnownVersion, latestPublishedVersion, validateTag } from '../domain/taxonomy.js';
import { chainHash } from '../lib/hash.js';
import { parseInstant, shiftForInstant, sliceIntervalAcrossShifts, toIstIso, toUtcIso, utcIsoToMs } from '../lib/time.js';

function shapeStop(stop) {
  return {
    stop_id: stop.stop_id,
    machine_id: stop.machine_id,
    cell_id: stop.cell_id,
    start_utc: stop.start_utc,
    end_utc: stop.end_utc,
    start_ist: toIstIso(utcIsoToMs(stop.start_utc)),
    end_ist: stop.end_utc ? toIstIso(utcIsoToMs(stop.end_utc)) : null,
    duration_seconds: stop.end_utc
      ? Math.round((utcIsoToMs(stop.end_utc) - utcIsoToMs(stop.start_utc)) / 1000)
      : null,
    is_blip: Boolean(stop.is_blip),
    status: stop.status,
    tag_status: stop.tag_status ?? 'untagged',
    reason_code: stop.reason_code ?? null,
    taxonomy_version: stop.tag_taxonomy_version ?? null,
  };
}

function operatorCellAllowed(app, request, stop, tabletId) {
  if (request.user.role !== 'operator' || !tabletId) return true;
  const tablet = app.db.prepare('SELECT cell_id FROM tablets WHERE id = ?').get(tabletId);
  return !tablet || tablet.cell_id === stop.cell_id;
}

export default async function stopRoutes(app) {
  // ------------------------------------------------------------------ reads
  app.get('/api/stops', { preHandler: app.authenticate }, async (request) => {
    const { cell_id: cellId, machine_id: machineId, status, tag_status: tagStatus } = request.query;
    const limit = Math.min(Number.parseInt(request.query.limit ?? '100', 10), 500);

    const clauses = [];
    const params = { limit };
    if (cellId) { clauses.push('m.cell_id = @cellId'); params.cellId = cellId; }
    if (machineId) { clauses.push('s.machine_id = @machineId'); params.machineId = machineId; }
    if (status) { clauses.push('s.status = @status'); params.status = status; }
    if (tagStatus) { clauses.push('sc.status = @tagStatus'); params.tagStatus = tagStatus; }

    const rows = app.db
      .prepare(
        `SELECT s.*, m.cell_id, sc.status AS tag_status, sc.reason_code,
                sc.taxonomy_version AS tag_taxonomy_version
           FROM stops s
           JOIN machines m ON m.id = s.machine_id
           LEFT JOIN stop_current sc ON sc.stop_id = s.stop_id
          ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
          ORDER BY s.start_utc DESC
          LIMIT @limit`,
      )
      .all(params);

    return { count: rows.length, stops: rows.map(shapeStop) };
  });

  app.get('/api/stops/:stopId', { preHandler: app.authenticate }, async (request, reply) => {
    const detail = getStopDetail(app.db, request.params.stopId);
    if (!detail) {
      return reply.code(404).send({
        error: 'not_found',
        message: `unknown stop ${request.params.stopId}`,
      });
    }

    return {
      ...shapeStop(detail),
      machine_label: detail.machine_label,
      current: detail.current,
      segments: detail.segments.map((s) => ({
        ...s,
        start_ist: toIstIso(utcIsoToMs(s.start_utc)),
        end_ist: toIstIso(utcIsoToMs(s.end_utc)),
      })),
      superseded_segments: (detail.superseded_segments ?? []).map((s) => ({
        ...s,
        start_ist: toIstIso(utcIsoToMs(s.start_utc)),
        end_ist: toIstIso(utcIsoToMs(s.end_utc)),
      })),
      tags: detail.tags,
    };
  });

  // -------------------------------------------------------------------- tag
  app.post('/api/stops/:stopId/tag', { preHandler: app.authenticate }, async (request, reply) => {
    const body = request.body ?? {};
    const stop = getStopContext(app.db, request.params.stopId);
    if (!stop) {
      return reply.code(404).send({ error: 'not_found', message: `unknown stop ${request.params.stopId}` });
    }
    if (stop.status === 'merged') {
      return reply.code(409).send({
        error: 'stop_merged',
        message: `stop ${stop.stop_id} was merged into ${stop.merged_into}`,
        merged_into: stop.merged_into,
      });
    }
    if (typeof body.code !== 'string' || body.code.length === 0) {
      return reply.code(400).send({ error: 'bad_request', message: 'code is required' });
    }

    const tabletId = body.tablet_id ?? request.session.tab ?? null;
    if (!operatorCellAllowed(app, request, stop, tabletId)) {
      return reply.code(403).send({
        error: 'forbidden',
        message: `tablet ${tabletId} cannot tag a stop in ${stop.cell_id}`,
      });
    }

    const version = body.taxonomy_version ?? latestPublishedVersion(app.db);
    if (!isKnownVersion(app.db, Number(version))) {
      return reply.code(422).send({
        error: 'unknown_taxonomy_version',
        message: `taxonomy version ${version} is not published`,
      });
    }

    const result = applyTag(app.db, {
      stopId: stop.stop_id,
      actor: request.user,
      role: request.user.role,
      code: body.code,
      comment: body.comment,
      partNumber: body.part_number,
      taxonomyVersion: Number(version),
      tabletId,
      clientRecordedAt: body.client_recorded_at,
      eventId: body.event_id,
    });

    if (!result.ok) {
      return reply.code(result.statusCode).send({
        error: result.error,
        message: result.message,
        details: result.details ?? null,
      });
    }

    return reply.code(result.duplicate ? 200 : 201).send({
      stop_id: stop.stop_id,
      event_id: result.event.event_id,
      duplicate: result.duplicate,
      status: result.current?.status ?? null,
      reason_code: result.current?.reason_code ?? null,
      taxonomy_version: result.current?.taxonomy_version ?? Number(version),
      provisional: result.provisional,
      warnings: result.warnings,
      conflict: result.conflicts.length > 0 || result.current?.status === 'conflict',
      conflict_with: result.conflicts,
    });
  });

  // ------------------------------------------------------------------ split
  app.post(
    '/api/stops/:stopId/split',
    { preHandler: app.requireRole('supervisor', 'manager') },
    async (request, reply) => {
      const stop = getStopContext(app.db, request.params.stopId);
      if (!stop) {
        return reply.code(404).send({ error: 'not_found', message: `unknown stop ${request.params.stopId}` });
      }
      if (stop.status === 'merged') {
        return reply.code(409).send({
          error: 'stop_merged',
          message: `stop ${stop.stop_id} was merged into ${stop.merged_into}`,
          merged_into: stop.merged_into,
        });
      }
      if (!stop.end_utc) {
        return reply.code(409).send({ error: 'stop_open', message: 'an open stop cannot be split' });
      }

      const body = request.body ?? {};
      const input = body.segments;
      if (!Array.isArray(input) || input.length !== 2) {
        return reply.code(400).send({
          error: 'bad_request',
          message: 'segments must be an array of exactly two { start, end, code } objects',
        });
      }

      const stopStart = stop.start_utc;
      const stopEnd = stop.end_utc;
      const stopMs = utcIsoToMs(stopEnd) - utcIsoToMs(stopStart);
      const segments = [];

      for (const [index, raw] of input.entries()) {
        const startMs = parseInstant(raw?.start);
        const endMs = parseInstant(raw?.end);
        if (startMs === null || endMs === null) {
          return reply.code(400).send({
            error: 'bad_request',
            message: `segments[${index}] needs valid start and end timestamps`,
          });
        }
        if (endMs <= startMs) {
          return reply.code(422).send({
            error: 'invalid_segment',
            message: `segments[${index}] end must be after start`,
          });
        }
        if (typeof raw.code !== 'string' || !raw.code) {
          return reply.code(400).send({
            error: 'bad_request',
            message: `segments[${index}].code is required`,
          });
        }

        const version = Number.isInteger(raw.taxonomy_version)
          ? raw.taxonomy_version
          : Number.isInteger(body.taxonomy_version)
            ? body.taxonomy_version
            : latestPublishedVersion(app.db);

        const check = validateTag(app.db, {
          version,
          code: raw.code,
          comment: raw.comment,
          partNumber: raw.part_number,
          role: request.user.role,
        });
        if (!check.ok) {
          return reply.code(422).send({
            error: 'invalid_segment',
            message: `segments[${index}]: ${check.errors.join('; ')}`,
          });
        }

        segments.push({
          segment_id: randomUUID(),
          start_utc: toUtcIso(startMs),
          end_utc: toUtcIso(endMs),
          reason_code: raw.code,
          taxonomy_version: version,
          warnings: check.warnings,
        });
      }

      if (segments[0].start_utc !== stopStart) {
        return reply.code(422).send({
          error: 'invalid_split',
          message: 'first segment must start exactly at the stop start',
        });
      }
      if (segments[1].end_utc !== stopEnd) {
        return reply.code(422).send({
          error: 'invalid_split',
          message: 'second segment must end exactly at the stop end',
        });
      }
      if (segments[0].end_utc !== segments[1].start_utc) {
        return reply.code(422).send({
          error: 'invalid_split',
          message: 'segments must be consecutive (no gap, no overlap)',
        });
      }
      if (segments[0].reason_code === segments[1].reason_code) {
        return reply.code(422).send({
          error: 'invalid_split',
          message: 'split segments must have distinct reason codes',
        });
      }
      const splitMs =
        utcIsoToMs(segments[1].end_utc) - utcIsoToMs(segments[0].start_utc);
      if (Math.abs(splitMs - stopMs) > 1000) {
        return reply.code(422).send({ error: 'invalid_split', message: 'segment duration must equal the stop duration' });
      }

      const eventId = body.event_id ?? randomUUID();
      const appended = appendEvent(app.db, {
        eventId,
        type: EVENT_TYPES.STOP_SPLIT,
        aggregateType: 'stop',
        aggregateId: stop.stop_id,
        actorUserId: request.user.id,
        actorRole: request.user.role,
        tabletId: body.tablet_id ?? request.session.tab ?? null,
        clientRecordedAt: body.client_recorded_at,
        taxonomyVersion: Number.isInteger(body.taxonomy_version)
          ? body.taxonomy_version
          : latestPublishedVersion(app.db),
        payload: {
          stop_id: stop.stop_id,
          cuts: [segments[0].end_utc],
          segments: segments.map(({ segment_id, start_utc, end_utc, reason_code, taxonomy_version }) => ({
            segment_id,
            start_utc,
            end_utc,
            reason_code,
            taxonomy_version,
          })),
          warnings: segments.flatMap((s) => s.warnings),
        },
      });

      if (appended.status === 'duplicate') {
        return reply.code(200).send({ stop_id: stop.stop_id, event_id: eventId, duplicate: true });
      }

      const split = app.db.transaction(() => {
        app.db
          .prepare('UPDATE stop_segments SET superseded_by = ? WHERE stop_id = ? AND superseded_by IS NULL')
          .run(eventId, stop.stop_id);
        const insert = app.db.prepare(
          `INSERT INTO stop_segments
             (segment_id, stop_id, start_utc, end_utc, reason_code, taxonomy_version, source_event_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const segment of segments) {
          insert.run(
            segment.segment_id,
            stop.stop_id,
            segment.start_utc,
            segment.end_utc,
            segment.reason_code,
            segment.taxonomy_version,
            eventId,
          );
        }
      });
      split();

      refreshDerived(app.db);

      return reply.code(201).send({
        stop_id: stop.stop_id,
        event_id: eventId,
        segments: app.db
          .prepare('SELECT * FROM stop_segments WHERE stop_id = ? AND superseded_by IS NULL ORDER BY start_utc')
          .all(stop.stop_id)
          .map((s) => ({
            ...s,
            start_ist: toIstIso(utcIsoToMs(s.start_utc)),
            end_ist: toIstIso(utcIsoToMs(s.end_utc)),
          })),
        warnings: segments.flatMap((s) => s.warnings),
      });
    },
  );

  // ------------------------------------------------------------------ merge
  app.post(
    '/api/stops/merge',
    { preHandler: app.requireRole('supervisor', 'manager') },
    async (request, reply) => {
      const body = request.body ?? {};
      const ids = Array.isArray(body.stop_ids) ? [...new Set(body.stop_ids)] : [];
      if (ids.length < 2) {
        return reply.code(400).send({
          error: 'bad_request',
          message: 'stop_ids must contain at least two distinct stop ids',
        });
      }

      const stops = ids.map((id) => getStopContext(app.db, id));
      if (stops.some((s) => !s)) {
        return reply.code(404).send({
          error: 'not_found',
          message: `unknown stop: ${ids.filter((id, i) => !stops[i]).join(', ')}`,
        });
      }
      if (!stops.every((s) => s.end_utc)) {
        return reply.code(409).send({ error: 'stop_open', message: 'open stops cannot be merged' });
      }
      if (stops.some((s) => s.status === 'merged')) {
        return reply.code(409).send({ error: 'already_merged', message: 'one or more stops are already merged' });
      }
      if (new Set(stops.map((s) => s.machine_id)).size !== 1) {
        return reply.code(422).send({
          error: 'not_adjacent',
          message: 'only stops on the same machine can be merged',
        });
      }

      stops.sort((a, b) => utcIsoToMs(a.start_utc) - utcIsoToMs(b.start_utc));
      const gapLimitMs = config.mergeGapSeconds * 1000;

      for (let i = 1; i < stops.length; i += 1) {
        const gap = utcIsoToMs(stops[i].start_utc) - utcIsoToMs(stops[i - 1].end_utc);
        if (gap < 0) {
          return reply.code(422).send({
            error: 'not_adjacent',
            message: `${stops[i - 1].stop_id} and ${stops[i].stop_id} overlap`,
          });
        }
        if (gap > gapLimitMs) {
          return reply.code(422).send({
            error: 'not_adjacent',
            message: `gap between ${stops[i - 1].stop_id} and ${stops[i].stop_id} exceeds ${config.mergeGapSeconds}s`,
          });
        }
      }

      let reasonCode = body.code ?? null;
      let version = Number.isInteger(body.taxonomy_version)
        ? body.taxonomy_version
        : latestPublishedVersion(app.db);

      if (reasonCode) {
        const check = validateTag(app.db, {
          version,
          code: reasonCode,
          comment: body.comment,
          partNumber: body.part_number,
          role: request.user.role,
        });
        if (!check.ok) {
          return reply.code(422).send({
            error: 'invalid_reason',
            message: check.errors.join('; '),
            details: check.errors,
          });
        }
      } else {
        const current = app.db
          .prepare('SELECT reason_code, taxonomy_version FROM stop_current WHERE stop_id = ?')
          .get(stops[0].stop_id);
        reasonCode = current?.reason_code ?? null;
        version = current?.taxonomy_version ?? version;
      }

      const survivor = stops[0];
      const unionStart = survivor.start_utc;
      const unionEnd = stops[stops.length - 1].end_utc;
      const eventId = body.event_id ?? randomUUID();

      const appended = appendEvent(app.db, {
        eventId,
        type: EVENT_TYPES.STOP_MERGED,
        aggregateType: 'stop',
        aggregateId: survivor.stop_id,
        actorUserId: request.user.id,
        actorRole: request.user.role,
        tabletId: body.tablet_id ?? request.session.tab ?? null,
        clientRecordedAt: body.client_recorded_at,
        taxonomyVersion: version,
        payload: {
          stop_ids: stops.map((s) => s.stop_id),
          survivor_stop_id: survivor.stop_id,
          union_start_utc: unionStart,
          union_end_utc: unionEnd,
          reason_code: reasonCode,
          gap_seconds: (utcIsoToMs(unionEnd) - utcIsoToMs(unionStart)) / 1000,
        },
      });

      if (appended.status === 'duplicate') {
        return reply.code(200).send({ stop_id: survivor.stop_id, event_id: eventId, duplicate: true });
      }

      const merge = app.db.transaction(() => {
        const loserIds = stops.slice(1).map((s) => s.stop_id);
        app.db
          .prepare(
            `UPDATE stops SET status = 'merged', merged_into = ?, updated_at_utc = ?
              WHERE stop_id IN (${loserIds.map(() => '?').join(',')})`,
          )
          .run(survivor.stop_id, toUtcIso(Date.now()), ...loserIds);

        app.db
          .prepare('UPDATE stops SET is_blip = 0 WHERE stop_id = ?')
          .run(survivor.stop_id);
        app.db
          .prepare(
            `UPDATE stop_segments SET superseded_by = ?
              WHERE stop_id IN (${stops.map(() => '?').join(',')}) AND superseded_by IS NULL`,
          )
          .run(eventId, ...stops.map((s) => s.stop_id));

        app.db
          .prepare(
            `INSERT INTO stop_segments
               (segment_id, stop_id, start_utc, end_utc, reason_code, taxonomy_version, source_event_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(randomUUID(), survivor.stop_id, unionStart, unionEnd, reasonCode, version, eventId);
      });
      merge();

      refreshDerived(app.db);

      return reply.code(201).send({
        event_id: eventId,
        survivor_stop_id: survivor.stop_id,
        merged_stop_ids: stops.map((s) => s.stop_id),
        machine_id: survivor.machine_id,
        start_utc: unionStart,
        end_utc: unionEnd,
        minutes: Math.round(((utcIsoToMs(unionEnd) - utcIsoToMs(unionStart)) / 60000) * 10) / 10,
        reason_code: reasonCode,
        taxonomy_version: version,
      });
    },
  );

  // ------------------------------------------------------------------ amend
  app.post(
    '/api/stops/:stopId/amend',
    { preHandler: app.requireRole('supervisor', 'manager') },
    async (request, reply) => {
      const body = request.body ?? {};
      const stop = getStopContext(app.db, request.params.stopId);
      if (!stop) {
        return reply.code(404).send({ error: 'not_found', message: `unknown stop ${request.params.stopId}` });
      }

      const why = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (why.length < 10) {
        return reply.code(400).send({
          error: 'bad_request',
          message: 'reason is required and must be at least 10 characters',
        });
      }
      if (typeof body.code !== 'string' || !body.code) {
        return reply.code(400).send({ error: 'bad_request', message: 'code is required' });
      }

      const stopStartMs = utcIsoToMs(stop.start_utc);
      const candidateShiftIds = stop.end_utc
        ? sliceIntervalAcrossShifts(stopStartMs, utcIsoToMs(stop.end_utc)).map((s) => s.shiftId)
        : [shiftForInstant(stopStartMs).id];
      const requestedShiftId = typeof body.shift_id === 'string' ? body.shift_id : null;
      const lookupShifts = requestedShiftId ? [requestedShiftId] : candidateShiftIds;

      const findSignoff = app.db.prepare(
        'SELECT * FROM shift_signoffs WHERE shift_id = ? ORDER BY signed_at_utc DESC LIMIT 1',
      );
      let signoff = null;
      for (const sid of lookupShifts) {
        signoff = findSignoff.get(sid);
        if (signoff) break;
      }
      if (!signoff) {
        return reply.code(409).send({
          error: 'not_signed_off',
          message: `shift ${lookupShifts[0]} has not been signed off; use /tag or /split instead`,
        });
      }

      const version = Number.isInteger(body.taxonomy_version)
        ? body.taxonomy_version
        : latestPublishedVersion(app.db);
      const check = validateTag(app.db, {
        version,
        code: body.code,
        comment: body.comment,
        partNumber: body.part_number,
        role: request.user.role,
      });
      if (!check.ok) {
        return reply.code(422).send({
          error: 'invalid_reason',
          message: check.errors.join('; '),
          details: check.errors,
        });
      }

      const current =
        app.db.prepare('SELECT * FROM stop_current WHERE stop_id = ?').get(stop.stop_id) ?? null;
      if (current?.reason_code === body.code && current?.status === 'tagged') {
        return reply.code(409).send({
          error: 'no_change',
          message: `stop ${stop.stop_id} is already tagged '${body.code}'`,
        });
      }

      const amendmentId = randomUUID();
      const createdAt = toUtcIso(Date.now());
      const before = {
        reason_code: current?.reason_code ?? null,
        taxonomy_version: current?.taxonomy_version ?? null,
        status: current?.status ?? 'untagged',
        covered_by_segment: Boolean(
          app.db
            .prepare('SELECT 1 FROM stop_segments WHERE stop_id = ? AND superseded_by IS NULL')
            .get(stop.stop_id),
        ),
      };
      const after = {
        reason_code: body.code,
        taxonomy_version: version,
        status: 'tagged',
        amendment_id: amendmentId,
      };

      const prevAmendment = app.db
        .prepare('SELECT hash FROM amendments WHERE signoff_id = ? ORDER BY created_at_utc DESC, rowid DESC LIMIT 1')
        .get(signoff.id);
      const prevHash = prevAmendment?.hash ?? signoff.snapshot_hash;
      const hashed = chainHash(prevHash, {
        amendment_id: amendmentId,
        signoff_id: signoff.id,
        stop_id: stop.stop_id,
        before,
        after,
        changed_by: request.user.id,
        reason: why,
        created_at_utc: createdAt,
      });

      const record = app.db.transaction(() => {
        appendEvent(app.db, {
          eventId: randomUUID(),
          type: EVENT_TYPES.AMENDMENT_APPLIED,
          aggregateType: 'stop',
          aggregateId: stop.stop_id,
          actorUserId: request.user.id,
          actorRole: request.user.role,
          tabletId: body.tablet_id ?? request.session.tab ?? null,
          taxonomyVersion: version,
          payload: {
            amendment_id: amendmentId,
            signoff_id: signoff.id,
            shift_id: signoff.shift_id,
            old_value: before,
            new_value: after,
            before,
            after,
            changed_by: { id: request.user.id, name: request.user.name, role: request.user.role },
            reason: why,
            timestamp: createdAt,
            why,
          },
        });

        app.db
          .prepare(
            `INSERT INTO amendments
               (id, signoff_id, target_type, target_id, before_json, after_json,
                actor_user_id, why, created_at_utc, prev_hash, hash)
             VALUES (?, ?, 'stop', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            amendmentId,
            signoff.id,
            stop.stop_id,
            JSON.stringify(before),
            JSON.stringify(after),
            request.user.id,
            why,
            createdAt,
            prevHash,
            hashed,
          );

        app.db
          .prepare(
            `INSERT INTO audit_chain (entity, entity_id, hash, prev_hash, created_at_utc)
             VALUES ('amendment', ?, ?, ?, ?)`,
          )
          .run(amendmentId, hashed, prevHash, createdAt);

        applyTag(app.db, {
          stopId: stop.stop_id,
          actor: request.user,
          role: request.user.role,
          code: body.code,
          comment: body.comment,
          partNumber: body.part_number,
          taxonomyVersion: version,
          tabletId: body.tablet_id ?? request.session.tab ?? null,
          eventId: randomUUID(),
          amendmentId,
          deferProjects: true,
        });
      });
      record();

      rebuildStopCurrent(app.db, stop.stop_id);
      rebuildAllocations(app.db);

      return reply.code(201).send({
        amendment_id: amendmentId,
        signoff_id: signoff.id,
        shift_id: signoff.shift_id,
        stop_id: stop.stop_id,
        old_value: before,
        new_value: after,
        before,
        after,
        changed_by: { id: request.user.id, name: request.user.name, role: request.user.role },
        reason: why,
        timestamp: createdAt,
        created_at_utc: createdAt,
        hash: hashed,
        prev_hash: prevHash,
        snapshot_unchanged: true,
        snapshot_hash: signoff.snapshot_hash,
      });
    },
  );
}
