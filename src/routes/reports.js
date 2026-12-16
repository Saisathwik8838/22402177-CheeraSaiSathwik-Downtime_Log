import { buildShiftReport, listShifts } from '../domain/reports.js';
import { verifyChain } from '../domain/events.js';
import { toIstIso, utcIsoToMs } from '../lib/time.js';

export default async function reportRoutes(app) {
  app.get('/api/shifts', { preHandler: app.authenticate }, async (request) => {
    const shifts = listShifts(app.db, {
      businessDate: request.query.date,
      limit: Math.min(Number.parseInt(request.query.limit ?? '20', 10), 100),
    }).map((s) => ({
      ...s,
      start_ist: toIstIso(utcIsoToMs(s.start_utc)),
      end_ist: toIstIso(utcIsoToMs(s.end_utc)),
    }));

    return { count: shifts.length, shifts };
  });

  app.get('/api/reports/shift/:shiftId', { preHandler: app.authenticate }, async (request, reply) => {
    const report = buildShiftReport(app.db, request.params.shiftId);
    if (!report) {
      return reply.code(404).send({
        error: 'not_found',
        message: `unknown shift ${request.params.shiftId}`,
        hint: 'shift ids look like 2026-11-10#A',
      });
    }
    return report;
  });

  app.get('/api/audit/verify', { preHandler: app.requireRole('supervisor', 'manager') }, async () => {
    return verifyChain(app.db);
  });

  app.get('/api/audit/events', { preHandler: app.requireRole('supervisor', 'manager') }, async (request) => {
    const limit = Math.min(Number.parseInt(request.query.limit ?? '50', 10), 200);
    const events = app.db
      .prepare(
        `SELECT e.*, u.name AS actor_name
           FROM events e LEFT JOIN users u ON u.id = e.actor_user_id
          ORDER BY e.id DESC LIMIT ?`,
      )
      .all(limit)
      .map((e) => ({ ...e, payload: JSON.parse(e.payload_json) }));

    return { count: events.length, events };
  });
}
