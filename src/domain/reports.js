import { toIstIso, utcIsoToMs } from '../lib/time.js';

const round1 = (n) => Math.round(n * 10) / 10;

/**
 * Shift report. Two attributions coexist on purpose (DESIGN.md D4):
 *  - minutes  : prorated across shift boundaries
 *  - events   : a stop counts once, in the shift containing its start
 */
export function buildShiftReport(db, shiftId) {
  const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(shiftId);
  if (!shift) return null;

  const rows = db
    .prepare(
      `SELECT a.segment_id, a.stop_id, a.minutes, a.reason_code, a.taxonomy_version,
              s.machine_id, s.start_utc, s.end_utc, s.is_blip,
              sc.status AS tag_status
         FROM shift_alloc a
         JOIN stops s ON s.stop_id = a.stop_id
         LEFT JOIN stop_current sc ON sc.stop_id = a.stop_id
        WHERE a.shift_id = ?
        ORDER BY s.start_utc ASC`,
    )
    .all(shiftId);

  let totalMinutes = 0;
  let taggedMinutes = 0;
  let conflictMinutes = 0;
  let untaggedMinutes = 0;
  let blipMinutes = 0;

  const drivers = new Map();
  const stopIds = new Set();
  const machineIds = new Set();

  for (const row of rows) {
    totalMinutes += row.minutes;
    stopIds.add(row.stop_id);
    machineIds.add(row.machine_id);
    if (row.is_blip) blipMinutes += row.minutes;

    // Disputed minutes consume machine time but must never influence the Pareto
    // of drivers (DESIGN.md D2).
    if (row.tag_status === 'conflict') {
      conflictMinutes += row.minutes;
      continue;
    }
    if (!row.reason_code) {
      untaggedMinutes += row.minutes;
      continue;
    }

    taggedMinutes += row.minutes;

    const key = row.reason_code;
    const existing = drivers.get(key) ?? {
      code: key,
      version: row.taxonomy_version,
      minutes: 0,
      stops: new Set(),
    };
    existing.minutes += row.minutes;
    existing.stops.add(row.stop_id);
    drivers.set(key, existing);
  }

  const openStops = db
    .prepare(
      `SELECT stop_id, machine_id, start_utc
         FROM stops
        WHERE end_utc IS NULL AND start_utc >= ? AND start_utc < ?
        ORDER BY start_utc ASC`,
    )
    .all(shift.start_utc, shift.end_utc);

  const driverList = [...drivers.values()]
    .map((d) => {
      const meta = db
        .prepare(
          `SELECT rc.label, rc.parent_code, parent.label AS parent_label
             FROM reason_codes rc
             LEFT JOIN reason_codes parent
               ON parent.version = rc.version AND parent.code = rc.parent_code
            WHERE rc.version = ? AND rc.code = ?`,
        )
        .get(d.version ?? 3, d.code);
      return {
        code: d.code,
        label: meta?.label ?? d.code,
        parent_code: meta?.parent_code ?? null,
        parent_label: meta?.parent_label ?? null,
        minutes: round1(d.minutes),
        share_pct: totalMinutes > 0 ? round1((d.minutes / totalMinutes) * 100) : 0,
        stop_count: d.stops.size,
      };
    })
    .sort((a, b) => b.minutes - a.minutes);

  return {
    shift: {
      id: shift.id,
      plant_id: shift.plant_id,
      business_date: shift.business_date,
      shift_code: shift.shift_code,
      start_utc: shift.start_utc,
      end_utc: shift.end_utc,
      start_ist: toIstIso(utcIsoToMs(shift.start_utc)),
      end_ist: toIstIso(utcIsoToMs(shift.end_utc)),
    },
    totals: {
      downtime_minutes: round1(totalMinutes),
      tagged_minutes: round1(taggedMinutes),
      untagged_minutes: round1(untaggedMinutes),
      conflict_minutes: round1(conflictMinutes),
      blip_minutes: round1(blipMinutes),
      coverage_pct: totalMinutes > 0 ? round1((taggedMinutes / totalMinutes) * 100) : 0,
      stop_count: stopIds.size,
      machine_count: machineIds.size,
      open_stop_count: openStops.length,
    },
    open_stops: openStops.map((s) => ({ ...s, start_ist: toIstIso(utcIsoToMs(s.start_utc)) })),
    drivers: driverList,
    boundary_stops: buildBoundaryStops(db, rows),
  };
}

/**
 * A stop spans a boundary when this shift holds fewer minutes of the stop (or
 * of its split segment) than the stop itself covers. The remainder lands in a
 * neighbouring shift; nothing is duplicated or dropped (DESIGN.md D4).
 */
function buildBoundaryStops(db, rows) {
  const segmentFor = db.prepare(
    'SELECT start_utc, end_utc FROM stop_segments WHERE segment_id = ?',
  );

  return rows
    .map((row) => {
      const stopMinutes = (utcIsoToMs(row.end_utc) - utcIsoToMs(row.start_utc)) / 60_000;
      const segment = segmentFor.get(row.segment_id);
      const pieceStart = segment ? utcIsoToMs(segment.start_utc) : utcIsoToMs(row.start_utc);
      const pieceEnd = segment ? utcIsoToMs(segment.end_utc) : utcIsoToMs(row.end_utc);
      const pieceMinutes = (pieceEnd - pieceStart) / 60_000;
      const spans = row.minutes + 0.01 < pieceMinutes;
      return {
        stop_id: row.stop_id,
        segment_id: row.segment_id,
        machine_id: row.machine_id,
        minutes_in_shift: round1(row.minutes),
        stop_minutes: round1(stopMinutes),
        spans_shift_boundary: spans,
      };
    })
    .filter((row) => row.spans_shift_boundary);
}

export function listShifts(db, { businessDate, limit = 20 } = {}) {
  if (businessDate) {
    return db
      .prepare('SELECT * FROM shifts WHERE business_date = ? ORDER BY shift_code')
      .all(businessDate);
  }
  return db.prepare('SELECT * FROM shifts ORDER BY start_utc DESC LIMIT ?').all(limit);
}
