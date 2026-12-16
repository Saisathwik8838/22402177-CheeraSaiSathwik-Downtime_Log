import { randomUUID } from 'node:crypto';
import { appendEvent, EVENT_TYPES } from '../domain/events.js';
import { buildShiftReport } from '../domain/reports.js';
import { ensureShift } from '../domain/projections.js';
import { latestPublishedVersion } from '../domain/taxonomy.js';
import { chainHash } from '../lib/hash.js';
import { shiftWindow, toIstIso, toUtcIso, utcIsoToMs } from '../lib/time.js';

const SHIFT_ID = /^(\d{4}-\d{2}-\d{2})#([ABC])$/;

/**
 * A sign-off is a frozen, hashed snapshot - not a status flag. Later changes
 * arrive as amendments and never touch these rows (DESIGN.md D3).
 */
export default async function signoffRoutes(app) {
  app.post(
    '/api/shifts/signoff',
    { preHandler: app.requireRole('supervisor', 'manager') },
    async (request, reply) => {
      const body = request.body ?? {};
      const shiftId = body.shift_id;
      if (typeof shiftId !== 'string') {
        return reply.code(400).send({ error: 'bad_request', message: 'shift_id is required' });
      }

      const match = SHIFT_ID.exec(shiftId);
      if (!match) {
        return reply.code(400).send({
          error: 'bad_request',
          message: 'shift_id must look like 2026-11-10#B',
        });
      }

      ensureShift(app.db, { ...shiftWindow(match[1], match[2]), plantId: 'UNIT-2' });

      const report = buildShiftReport(app.db, shiftId);
      if (!report) {
        return reply.code(404).send({ error: 'not_found', message: `unknown shift ${shiftId}` });
      }

      const existing = app.db
        .prepare('SELECT id, snapshot_hash, signed_at_utc FROM shift_signoffs WHERE shift_id = ? ORDER BY signed_at_utc DESC LIMIT 1')
        .get(shiftId);
      if (existing) {
        return reply.code(409).send({
          error: 'already_signed_off',
          message: `shift ${shiftId} is already signed off; record an amendment instead`,
          signoff_id: existing.id,
          snapshot_hash: existing.snapshot_hash,
        });
      }

      const taxonomyVersion = latestPublishedVersion(app.db);
      const signoffId = randomUUID();
      const signedAtUtc = toUtcIso(Date.now());
      const versionFor = app.db.prepare(
        'SELECT MAX(taxonomy_version) AS version FROM shift_alloc WHERE shift_id = ? AND reason_code = ?',
      );

      const lines = report.drivers
        .map((driver) => ({
          code: driver.code,
          taxonomy_version: versionFor.get(shiftId, driver.code)?.version ?? taxonomyVersion,
          minutes: driver.minutes,
          stop_count: driver.stop_count,
        }))
        .sort((a, b) => a.code.localeCompare(b.code));

      const previous = app.db
        .prepare('SELECT snapshot_hash FROM shift_signoffs ORDER BY signed_at_utc DESC, rowid DESC LIMIT 1')
        .get();
      const prevHash = previous?.snapshot_hash ?? null;

      const snapshot = {
        signoff_id: signoffId,
        shift_id: shiftId,
        signed_by: request.user.id,
        signed_at_utc: signedAtUtc,
        taxonomy_version: taxonomyVersion,
        total_minutes: report.totals.downtime_minutes,
        tagged_minutes: report.totals.tagged_minutes,
        coverage_pct: report.totals.coverage_pct,
        open_stop_count: report.totals.open_stop_count,
        stop_count: report.totals.stop_count,
        lines,
      };
      const snapshotHash = chainHash(prevHash, snapshot);

      const warnings = [];
      if (report.totals.open_stop_count > 0) {
        warnings.push(`${report.totals.open_stop_count} stop(s) still open; their minutes will arrive as amendments`);
      }
      if (report.totals.coverage_pct < 90) {
        warnings.push(`tagged coverage is ${report.totals.coverage_pct}% (below 90%)`);
      }
      if (report.totals.conflict_minutes > 0) {
        warnings.push(`${report.totals.conflict_minutes} disputed minute(s) excluded from drivers`);
      }

      const save = app.db.transaction(() => {
        app.db
          .prepare(
            `INSERT INTO shift_signoffs
               (id, shift_id, signed_by, signed_at_utc, taxonomy_version, total_minutes,
                tagged_minutes, coverage_pct, open_stop_count, snapshot_hash, prev_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            signoffId,
            shiftId,
            request.user.id,
            signedAtUtc,
            taxonomyVersion,
            report.totals.downtime_minutes,
            report.totals.tagged_minutes,
            report.totals.coverage_pct,
            report.totals.open_stop_count,
            snapshotHash,
            prevHash,
          );

        const insertLine = app.db.prepare(
          `INSERT INTO signoff_lines (signoff_id, code, taxonomy_version, minutes, stop_count)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const line of lines) {
          insertLine.run(signoffId, line.code, line.taxonomy_version, line.minutes, line.stop_count);
        }

        app.db
          .prepare(
            `INSERT INTO audit_chain (entity, entity_id, hash, prev_hash, created_at_utc)
             VALUES ('shift_signoff', ?, ?, ?, ?)`,
          )
          .run(signoffId, snapshotHash, prevHash, signedAtUtc);

        appendEvent(app.db, {
          eventId: randomUUID(),
          type: EVENT_TYPES.SHIFT_SIGNED_OFF,
          aggregateType: 'shift',
          aggregateId: shiftId,
          actorUserId: request.user.id,
          actorRole: request.user.role,
          tabletId: body.tablet_id ?? request.session.tab ?? null,
          taxonomyVersion,
          payload: { ...snapshot, snapshot_hash: snapshotHash, prev_hash: prevHash },
        });
      });
      save();

      return reply.code(201).send({
        signoff_id: signoffId,
        shift_id: shiftId,
        signed_by: { id: request.user.id, name: request.user.name, role: request.user.role },
        signed_at_utc: signedAtUtc,
        signed_at_ist: toIstIso(utcIsoToMs(signedAtUtc)),
        taxonomy_version: taxonomyVersion,
        totals: report.totals,
        lines,
        snapshot_hash: snapshotHash,
        prev_hash: prevHash,
        immutable: true,
        warnings,
      });
    },
  );

  app.get(
    '/api/shifts/:shiftId/signoff',
    { preHandler: app.authenticate },
    async (request, reply) => {
      const signoff = app.db
        .prepare(
          `SELECT s.*, u.name AS signed_by_name
             FROM shift_signoffs s LEFT JOIN users u ON u.id = s.signed_by
            WHERE s.shift_id = ? ORDER BY s.signed_at_utc DESC LIMIT 1`,
        )
        .get(request.params.shiftId);
      if (!signoff) {
        return reply.code(404).send({ error: 'not_found', message: 'shift has not been signed off' });
      }

      const amendments = app.db
        .prepare('SELECT * FROM amendments WHERE signoff_id = ? ORDER BY created_at_utc ASC')
        .all(signoff.id)
        .map((a) => ({
          ...a,
          before: JSON.parse(a.before_json),
          after: JSON.parse(a.after_json),
        }));

      return {
        signoff,
        lines: app.db
          .prepare('SELECT * FROM signoff_lines WHERE signoff_id = ? ORDER BY code')
          .all(signoff.id),
        amendments,
        frozen: true,
      };
    },
  );
}
