import { getTaxonomy, latestPublishedVersion } from '../domain/taxonomy.js';
import { ensureShift } from '../domain/projections.js';
import { DAY_MS, SHIFT_CODES, shiftWindow, toIstIso, toUtcIso, utcIsoToMs } from '../lib/time.js';

/**
 * One round trip that gives a tablet everything it needs to work offline:
 * taxonomy snapshot, its cell's stops, cached users for offline grants and the
 * server clock for skew measurement (DESIGN.md section 2).
 */
export default async function bootstrapRoutes(app) {
  app.get('/api/bootstrap', { preHandler: app.authenticate }, async (request, reply) => {
    const tabletId = request.query.tablet_id ?? request.session.tab ?? null;
    const requestedVersion = request.query.taxonomy_version
      ? Number.parseInt(request.query.taxonomy_version, 10)
      : null;

    const tablet = tabletId
      ? app.db
          .prepare(
            `SELECT t.id, t.cell_id, t.wifi_class, c.name AS cell_name
               FROM tablets t JOIN cells c ON c.id = t.cell_id
              WHERE t.id = ?`,
          )
          .get(tabletId)
      : null;

    if (tabletId && !tablet) {
      return reply.code(404).send({ error: 'not_found', message: `unknown tablet ${tabletId}` });
    }

    const taxonomyVersion = requestedVersion ?? latestPublishedVersion(app.db);
    const taxonomy = getTaxonomy(app.db, taxonomyVersion);
    if (!taxonomy) {
      return reply.code(404).send({
        error: 'not_found',
        message: `taxonomy version ${taxonomyVersion} not published`,
      });
    }

    // A shared tablet may cache only its own cell; supervisors/managers see all cells.
    const scopedToCell = tablet && request.user.role === 'operator';
    const stopClauses = [];
    const stopParams = { limit: Number.parseInt(request.query.limit ?? '200', 10) };
    if (scopedToCell) {
      stopClauses.push('m.cell_id = @cellId');
      stopParams.cellId = tablet.cell_id;
    }

    const stops = app.db
      .prepare(
        `SELECT s.stop_id, s.machine_id, m.cell_id, s.start_utc, s.end_utc,
                s.status, s.is_blip, sc.status AS tag_status, sc.reason_code,
                sc.taxonomy_version AS tag_taxonomy_version
           FROM stops s
           JOIN machines m ON m.id = s.machine_id
           LEFT JOIN stop_current sc ON sc.stop_id = s.stop_id
          ${stopClauses.length ? `WHERE ${stopClauses.join(' AND ')}` : ''}
          ORDER BY s.start_utc DESC
          LIMIT @limit`,
      )
      .all(stopParams)
      .map((s) => ({
        ...s,
        start_ist: toIstIso(utcIsoToMs(s.start_utc)),
        end_ist: s.end_utc ? toIstIso(utcIsoToMs(s.end_utc)) : null,
        duration_seconds: s.end_utc
          ? Math.round((utcIsoToMs(s.end_utc) - utcIsoToMs(s.start_utc)) / 1000)
          : null,
      }));

    // Materialise the shifts the client will report against, so the tablet can
    // work offline without inventing shift boundaries.
    const businessDates = new Set([toIstIso(Date.now()).slice(0, 10)]);
    for (const stop of stops) businessDates.add(stop.start_ist.slice(0, 10));
    const shiftRows = [];
    for (const businessDate of businessDates) {
      for (const code of SHIFT_CODES) {
        const window = shiftWindow(businessDate, code);
        ensureShift(app.db, { ...window, plantId: 'UNIT-2' });
      }
    }
    const earliest = [...businessDates].sort()[0];
    shiftRows.push(
      ...app.db
        .prepare('SELECT * FROM shifts WHERE start_utc >= ? ORDER BY start_utc ASC')
        .all(toUtcIso(utcIsoToMs(`${earliest}T00:00:00+05:30`))),
    );

    const users = app.db
      .prepare('SELECT id, name, role FROM users WHERE active = 1 ORDER BY name')
      .all();

    return {
      server_time_utc: toUtcIso(Date.now()),
      server_time_ist: toIstIso(Date.now()),
      server_epoch_ms: Date.now(),
      tablet,
      cell: tablet ? { id: tablet.cell_id, name: tablet.cell_name, wifi_class: tablet.wifi_class } : null,
      taxonomy,
      taxonomy_version: taxonomy.version,
      stops,
      shifts: shiftRows,
      users,
      open_stop_count: stops.filter((s) => s.end_utc === null).length,
      cache_ttl_seconds: Math.floor(DAY_MS / 1000),
    };
  });
}
