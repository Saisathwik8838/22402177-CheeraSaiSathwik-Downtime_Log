/**
 * Time handling. The server is the only clock authority: everything is stored
 * as UTC ISO-8601 with second precision, IST is a presentation concern.
 *
 * Shifts (Asia/Kolkata, +05:30, no DST):
 *   A 06:00-14:00   B 14:00-22:00   C 22:00-06:00 (next day)
 */

export const IST_OFFSET_MINUTES = 330;
export const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60_000;
export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export const SHIFT_CODES = ['A', 'B', 'C'];
export const SHIFT_START_HOUR = { A: 6, B: 14, C: 22 };
export const SHIFT_LENGTH_HOURS = 8;

export const BLIP_THRESHOLD_SECONDS = 60;
export const MERGE_GAP_SECONDS = 300;

const pad = (n, size = 2) => String(n).padStart(size, '0');

/** UTC instant -> IST wall-clock parts. */
export function istParts(ms) {
  const d = new Date(ms + IST_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

/** IST wall-clock -> UTC instant (ms). Date.UTC normalises hour overflow (e.g. 30:00). */
export function istWallTimeToMs(year, month, day, hour = 0, minute = 0, second = 0) {
  return Date.UTC(year, month - 1, day, hour, minute, second) - IST_OFFSET_MS;
}

export function formatDateKey(year, month, day) {
  return `${year}-${pad(month)}-${pad(day)}`;
}

export function istDateKey(ms) {
  const p = istParts(ms);
  return formatDateKey(p.year, p.month, p.day);
}

export function addDays(dateKey, delta) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return formatDateKey(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** 'YYYY-MM-DDTHH:MM:SSZ' - the only timestamp format we store. */
export function toUtcIso(ms) {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

export function toIstIso(ms) {
  const p = istParts(ms);
  return `${formatDateKey(p.year, p.month, p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}+05:30`;
}

/** Parse an ISO-8601 instant (with Z or +05:30). Returns ms or null. */
export function parseInstant(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function utcIsoToMs(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Shift window for a business date + code. */
export function shiftWindow(businessDate, shiftCode) {
  const [year, month, day] = businessDate.split('-').map(Number);
  const startHour = SHIFT_START_HOUR[shiftCode];
  const startMs = istWallTimeToMs(year, month, day, startHour);
  const endMs = istWallTimeToMs(year, month, day, startHour + SHIFT_LENGTH_HOURS);
  return {
    id: `${businessDate}#${shiftCode}`,
    businessDate,
    shiftCode,
    startMs,
    endMs,
    startUtc: toUtcIso(startMs),
    endUtc: toUtcIso(endMs),
  };
}

/** Which shift contains this instant (a shift, not a clock time, owns every minute). */
export function shiftForInstant(ms) {
  const dateKey = istDateKey(ms);
  for (const candidate of [addDays(dateKey, -1), dateKey, addDays(dateKey, 1)]) {
    for (const code of SHIFT_CODES) {
      const window = shiftWindow(candidate, code);
      if (ms >= window.startMs && ms < window.endMs) return window;
    }
  }
  throw new Error(`No shift window covers ${toUtcIso(ms)}`);
}

/** Split an interval into per-shift minute slices (DESIGN.md D4). */
export function sliceIntervalAcrossShifts(startMs, endMs) {
  const slices = [];
  let cursor = startMs;
  let guard = 0;
  while (cursor < endMs && guard < 64) {
    const window = shiftForInstant(cursor);
    const sliceEnd = Math.min(endMs, window.endMs);
    slices.push({
      shiftId: window.id,
      businessDate: window.businessDate,
      shiftCode: window.shiftCode,
      startMs: cursor,
      endMs: sliceEnd,
      minutes: (sliceEnd - cursor) / MINUTE_MS,
    });
    cursor = sliceEnd;
    guard += 1;
  }
  return slices;
}

/** Business date a stop belongs to for the "events" view (its start shift). */
export function startShiftOf(startMs) {
  return shiftForInstant(startMs);
}

export function durationSeconds(startMs, endMs) {
  return Math.round((endMs - startMs) / 1000);
}

export function isBlip(startMs, endMs, thresholdSeconds = BLIP_THRESHOLD_SECONDS) {
  return endMs - startMs < thresholdSeconds * 1000;
}
