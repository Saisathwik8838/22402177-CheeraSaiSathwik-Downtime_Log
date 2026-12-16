import { applyTag, latestTagsByActor } from '../domain/tagging.js';
import { refreshDerived } from '../domain/projections.js';
import { getCodeMap, getTaxonomy, isKnownVersion, latestPublishedVersion } from '../domain/taxonomy.js';
import { toUtcIso } from '../lib/time.js';

const SUPPORTED = new Set(['STOP_TAGGED', 'STOP_TAG_REVISED']);

/**
 * Offline batch ingestion. Events are append-only and idempotent on event_id,
 * so a tablet can retry the same outbox forever. An event keeps the taxonomy
 * version it was created under: a v3 tag synced after the v4 rollout is still
 * valid history (DESIGN.md D4).
 */
export default async function syncRoutes(app) {
  app.post('/api/sync', { preHandler: app.authenticate }, async (request, reply) => {
    const body = request.body ?? {};
    if (!Array.isArray(body.events)) {
      return reply.code(400).send({
        error: 'bad_request',
        message: 'events must be an array of queued client events',
      });
    }

    const tabletId = body.tablet_id ?? request.session.tab ?? null;
    const batchVersion = Number.isInteger(body.taxonomy_version) ? body.taxonomy_version : null;
    const latest = latestPublishedVersion(app.db);
    const serverTime = toUtcIso(Date.now());

    const accepted = [];
    const duplicates = [];
    const rejected = [];
    const touched = new Set();
    const baseTagCounts = new Map();

    for (const raw of body.events) {
      const eventId = typeof raw?.event_id === 'string' && raw.event_id ? raw.event_id : null;
      if (!eventId) {
        rejected.push({ event_id: null, error: 'missing_event_id', message: 'every queued event needs a stable event_id' });
        continue;
      }

      const type = raw.type ?? 'STOP_TAGGED';
      if (!SUPPORTED.has(type)) {
        rejected.push({ event_id: eventId, error: 'unsupported_event_type', message: `type '${type}' cannot be synced from a tablet` });
        continue;
      }

      const stopId = raw.stop_id ?? raw.aggregate_id;
      if (typeof stopId !== 'string' || !stopId) {
        rejected.push({ event_id: eventId, error: 'missing_stop_id', message: 'stop_id is required' });
        continue;
      }

      const version = Number.isInteger(raw.taxonomy_version) ? raw.taxonomy_version : batchVersion;
      if (version !== null && !isKnownVersion(app.db, version)) {
        rejected.push({
          event_id: eventId,
          stop_id: stopId,
          error: 'taxonomy_version_not_published',
          message: `event was created under taxonomy v${version}, which this server has not published`,
          server_taxonomy_version: latest,
        });
        continue;
      }

      if (typeof raw.code !== 'string' || !raw.code) {
        rejected.push({ event_id: eventId, stop_id: stopId, error: 'missing_code', message: 'code is required' });
        continue;
      }

      const result = applyTag(app.db, {
        stopId,
        actor: request.user,
        role: request.user.role,
        code: raw.code,
        comment: raw.comment,
        partNumber: raw.part_number,
        taxonomyVersion: Number.isInteger(version) ? version : latest,
        tabletId,
        clientRecordedAt: raw.client_recorded_at,
        eventId,
        deferProjects: true,
      });

      if (!result.ok) {
        rejected.push({
          event_id: eventId,
          stop_id: stopId,
          error: result.error,
          message: result.message,
          details: result.details ?? null,
        });
        continue;
      }

      if (result.duplicate) {
        duplicates.push({ event_id: eventId, stop_id: stopId });
        continue;
      }

      touched.add(stopId);
      if (Number.isInteger(raw.base_tag_count)) baseTagCounts.set(eventId, raw.base_tag_count);

      accepted.push({
        event_id: eventId,
        stop_id: stopId,
        code: raw.code,
        taxonomy_version: result.event.taxonomy_version,
        provisional: result.provisional,
        warnings: result.warnings,
        conflict: result.conflicts.length > 0,
        conflict_with: result.conflicts,
        clock_skew_ms: result.event.clock_skew_ms ?? null,
        stale: false,
      });
    }

    refreshDerived(app.db);

    const conflicts = [];
    for (const stopId of touched) {
      const current = app.db.prepare('SELECT * FROM stop_current WHERE stop_id = ?').get(stopId);
      if (current?.status !== 'conflict') continue;
      conflicts.push({
        stop_id: stopId,
        status: 'conflict',
        server_reason_code: current.reason_code,
        tags: latestTagsByActor(app.db, stopId).map((event) => ({
          event_id: event.event_id,
          actor_user_id: event.actor_user_id,
          tablet_id: event.tablet_id,
          code: JSON.parse(event.payload_json).code,
          taxonomy_version: event.taxonomy_version,
          server_received_at_utc: event.server_received_at_utc,
        })),
        needs_supervisor: true,
      });
    }

    for (const entry of accepted) {
      const current = app.db.prepare('SELECT tag_count FROM stop_current WHERE stop_id = ?').get(entry.stop_id);
      const base = baseTagCounts.get(entry.event_id);
      if (Number.isInteger(base) && current && current.tag_count > base + 1) entry.stale = true;
    }

    const updateAvailable =
      Number.isInteger(batchVersion) && Number.isInteger(latest) && batchVersion < latest
        ? {
            from_version: batchVersion,
            to_version: latest,
            taxonomy: getTaxonomy(app.db, latest),
            code_map: getCodeMap(app.db, batchVersion, latest),
          }
        : null;

    return {
      server_time_utc: serverTime,
      taxonomy_version: latest,
      taxonomy_update: updateAvailable,
      received: body.events.length,
      accepted: accepted.length,
      duplicates: duplicates.length,
      rejected: rejected.length,
      results: { accepted, duplicates, rejected },
      conflicts,
    };
  });
}
