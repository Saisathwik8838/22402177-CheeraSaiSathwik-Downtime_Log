import { getStopDetail } from '../domain/projections.js';
import { toIstIso, utcIsoToMs } from '../lib/time.js';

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

export default async function stopRoutes(app) {
  app.get('/api/stops', { preHandler: app.authenticate }, async (request) => {
    const { cell_id: cellId, machine_id: machineId, status, tag_status: tagStatus } = request.query;
    const limit = Math.min(Number.parseInt(request.query.limit ?? '100', 10), 500);

    const clauses = [];
    const params = { limit };
    if (cellId) { clauses.push('m.cell_id = @cellId'); params.cellId = cellId; }
    if (machineId) { clauses.push('s.machine_id = @machineId'); params.machineId = machineId; }
    if (status) { clauses.push('s.status = @status'); params.status = status; }
    if (tagStatus) { clauses.push("sc.status = @tagStatus"); params.tagStatus = tagStatus; }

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
      tags: detail.tags,
    };
  });
}
