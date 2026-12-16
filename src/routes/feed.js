import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { appendEvent, EVENT_TYPES } from '../domain/events.js';
import { refreshDerived, refreshStopFlags } from '../domain/projections.js';
import { parseInstant, toUtcIso, utcIsoToMs } from '../lib/time.js';

/**
 * Machine feed ingestion. The feed is authoritative for start/end and is
 * idempotent on stop_id, so replaying a feed file is always safe.
 * Left unauthenticated on purpose: it models a LAN-only machine integration.
 */
export default async function feedRoutes(app) {
  app.post('/api/feed/stops', async (request, reply) => {
    const body = request.body;
    const incoming = Array.isArray(body) ? body : body?.stops;
    if (!Array.isArray(incoming)) {
      return reply.code(400).send({
        error: 'bad_request',
        message: 'expected an array of stops, or { "stops": [...] }',
      });
    }

    const accepted = [];
    const duplicates = [];
    const rejected = [];

    const machineExists = app.db.prepare('SELECT 1 FROM machines WHERE id = ?');
    const existingStop = app.db.prepare('SELECT * FROM stops WHERE stop_id = ?');
    const insertStop = app.db.prepare(
      `INSERT INTO stops (stop_id, machine_id, start_utc, end_utc, source, feed_seq,
                          is_blip, status, ingested_at_utc, updated_at_utc)
       VALUES (@stop_id, @machine_id, @start_utc, @end_utc, 'feed', @feed_seq,
               0, @status, @now, @now)`,
    );
    const updateStop = app.db.prepare(
      `UPDATE stops SET machine_id = @machine_id, start_utc = @start_utc, end_utc = @end_utc,
              updated_at_utc = @now
        WHERE stop_id = @stop_id`,
    );
    const reject = app.db.prepare(
      'INSERT INTO feed_rejects (stop_id, raw_json, reason, received_at_utc) VALUES (?, ?, ?, ?)',
    );

    const ingest = app.db.transaction((entries) => {
      const now = toUtcIso(Date.now());
      let seq = app.db.prepare('SELECT COALESCE(MAX(feed_seq), 0) AS seq FROM stops').get().seq;

      for (const entry of entries) {
        const stopId = typeof entry?.stop_id === 'string' ? entry.stop_id.trim() : '';
        const fail = (reason) => {
          rejected.push({ stop_id: stopId || null, reason });
          reject.run(stopId || null, JSON.stringify(entry ?? null), reason, now);
        };

        if (!stopId) {
          fail('missing stop_id');
          continue;
        }
        if (!entry.machine || !machineExists.get(entry.machine)) {
          fail(`unknown machine '${entry.machine ?? ''}'`);
          continue;
        }

        const startMs = parseInstant(entry.start);
        const endMs = entry.end === null || entry.end === undefined ? null : parseInstant(entry.end);

        if (startMs === null) {
          fail('invalid start timestamp');
          continue;
        }
        if (entry.end !== null && entry.end !== undefined && endMs === null) {
          fail('invalid end timestamp');
          continue;
        }
        if (endMs !== null && endMs <= startMs) {
          fail('end must be after start');
          continue;
        }
        if (endMs !== null && endMs - startMs > config.maxStopHours * 3_600_000) {
          fail(`duration exceeds ${config.maxStopHours}h sanity limit`);
          continue;
        }

        const startUtc = toUtcIso(startMs);
        const endUtc = endMs === null ? null : toUtcIso(endMs);
        const existing = existingStop.get(stopId);

        if (existing && existing.start_utc === startUtc && existing.end_utc === endUtc) {
          duplicates.push(stopId);
          continue;
        }

        seq += 1;
        if (existing) {
          updateStop.run({
            stop_id: stopId,
            machine_id: entry.machine,
            start_utc: startUtc,
            end_utc: endUtc,
            now,
          });

          // An open stop closing is audit-relevant: operators may have tagged it
          // while it was still running, and its minutes now belong to a shift.
          if (existing.end_utc === null && endUtc !== null) {
            appendEvent(app.db, {
              eventId: randomUUID(),
              type: EVENT_TYPES.FEED_STOP_CLOSED,
              aggregateType: 'stop',
              aggregateId: stopId,
              actorRole: 'system',
              payload: { stop_id: stopId, previous_end_utc: null, end_utc: endUtc },
            });
          }
        } else {
          insertStop.run({
            stop_id: stopId,
            machine_id: entry.machine,
            start_utc: startUtc,
            end_utc: endUtc,
            feed_seq: entry.feed_seq ?? seq,
            status: endUtc === null ? 'open' : 'closed',
            now,
          });
        }

        refreshStopFlags(app.db, stopId);
        accepted.push({ stop_id: stopId, status: endUtc === null ? 'open' : 'closed' });
      }
    });

    ingest(incoming);
    refreshDerived(app.db);

    const failed = rejected.length > 0;

    return reply.code(failed && accepted.length === 0 ? 422 : 200).send({
      received: incoming.length,
      accepted: accepted.length,
      duplicates: duplicates.length,
      rejected: rejected.length,
      details: { accepted, duplicates, rejected },
      server_time_utc: toUtcIso(Date.now()),
    });
  });

  app.get('/api/feed/rejects', { preHandler: app.authenticate }, async (request) => {
    const limit = Math.min(Number.parseInt(request.query.limit ?? '20', 10), 100);
    return {
      rejects: app.db
        .prepare('SELECT * FROM feed_rejects ORDER BY id DESC LIMIT ?')
        .all(limit),
    };
  });

  app.get('/api/feed/stops', { preHandler: app.authenticate }, async () => {
    const stops = app.db
      .prepare(
        `SELECT s.*, m.cell_id,
                s.start_utc AS start, s.end_utc AS end
           FROM stops s JOIN machines m ON m.id = s.machine_id
          ORDER BY s.start_utc ASC`,
      )
      .all();
    return {
      stops: stops.map((s) => ({
        stop_id: s.stop_id,
        machine: s.machine_id,
        cell: s.cell_id,
        start: s.start,
        end: s.end,
        start_epoch_ms: utcIsoToMs(s.start),
        duration_seconds: s.end ? Math.round((utcIsoToMs(s.end) - utcIsoToMs(s.start)) / 1000) : null,
        is_blip: Boolean(s.is_blip),
        status: s.status,
      })),
    };
  });
}
