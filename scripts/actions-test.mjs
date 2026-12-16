/**
 * Exercises the write endpoints against a running, freshly seeded server.
 *   npm run test:actions
 */
import { randomUUID } from 'node:crypto';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const base = (await (async () => {
  for (const candidate of ['http://127.0.0.1:8080', 'https://127.0.0.1:8080']) {
    try {
      const probe = await fetch(`${candidate}/api/health`);
      if (probe.ok) return candidate;
    } catch { /* next */ }
  }
  throw new Error('server not reachable on :8080');
})()).replace(/\/$/, '');

let failures = 0;
const log = (ok, name, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  -> ${detail}`}`);
};

async function login(pin, tablet) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pin, tablet_id: tablet }),
  });
  if (!res.ok) throw new Error(`login ${pin} failed: ${res.status}`);
  const cookie = (res.headers.getSetCookie?.()[0] ?? '').split(';')[0];
  return { cookie, user: (await res.json()).user };
}

async function call(path, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}

const ravi = await login('1111', 'TAB-C2');
const meena = await login('2222', 'TAB-C2');
const karthik = await login('3333', 'TAB-C2');
const anitha = await login('4444', 'TAB-C2');

// 1. glove-speed tag: material without the PN extra input is still accepted
const t1 = await call('/api/stops/S-1003/tag', {
  method: 'POST',
  cookie: ravi.cookie,
  body: { code: 'material.raw', tablet_id: 'TAB-C2' },
});
log(t1.status === 201 && t1.json.provisional === true && t1.json.status === 'tagged_incomplete',
  'tag S-1003 material without PN is provisional, not blocked', JSON.stringify(t1.json));

// 2. supervisor-only code rejected for an operator
const t2 = await call('/api/stops/S-1004/tag', {
  method: 'POST', cookie: ravi.cookie, body: { code: 'planned.pm', tablet_id: 'TAB-C2' },
});
log(t2.status === 422 && t2.json.error === 'invalid_tag', 'operator cannot use supervisor-only reason', JSON.stringify(t2.json));

// 3. conflicting second operator
const t3 = await call('/api/stops/S-1003/tag', {
  method: 'POST', cookie: meena.cookie, body: { code: 'breakdown.mechanical', tablet_id: 'TAB-C2' },
});
log(t3.status === 201 && t3.json.conflict === true && t3.json.status === 'conflict',
  'Meena disagrees with Ravi -> conflict flagged, both kept', JSON.stringify(t3.json));

// 4. split S-1003 into 25 min breakdown + 20 min material
const split = await call('/api/stops/S-1003/split', {
  method: 'POST',
  cookie: anitha.cookie,
  body: {
    segments: [
      { start: '2026-11-10T13:40:00+05:30', end: '2026-11-10T14:05:00+05:30', code: 'breakdown.mechanical' },
      { start: '2026-11-10T14:05:00+05:30', end: '2026-11-10T14:25:00+05:30', code: 'material.raw', part_number: 'PN-12345' },
    ],
  },
});
log(split.status === 201 && split.json.segments.length === 2, 'split S-1003 into 25 + 20 min', JSON.stringify(split.json).slice(0, 240));

// 5. merge S-1008 + S-1009
const merge = await call('/api/stops/merge', {
  method: 'POST', cookie: anitha.cookie, body: { stop_ids: ['S-1008', 'S-1009'], code: 'tooling.scheduled' },
});
log(merge.status === 201 && merge.json.minutes === 41, 'merge S-1008 + S-1009 into 41 min', JSON.stringify(merge.json));

// 6. sign off shift A
const signoff = await call('/api/shifts/signoff', {
  method: 'POST', cookie: anitha.cookie, body: { shift_id: '2026-11-10#A' },
});
log(signoff.status === 201 && signoff.json.immutable === true && Boolean(signoff.json.snapshot_hash),
  'shift A sign-off snapshot is hashed', JSON.stringify(signoff.json).slice(0, 240));

const resign = await call('/api/shifts/signoff', {
  method: 'POST', cookie: anitha.cookie, body: { shift_id: '2026-11-10#A' },
});
log(resign.status === 409, 'second sign-off is rejected (amend instead)', JSON.stringify(resign.json).slice(0, 160));

// 7. post-sign-off amendment
const amend = await call('/api/stops/S-1001/amend', {
  method: 'POST',
  cookie: anitha.cookie,
  body: { code: 'breaks.meal', reason: 'Operator corrected the break reason next morning' },
});
log(amend.status === 201 && amend.json.snapshot_unchanged === true && amend.json.before.reason_code !== amend.json.after.reason_code,
  'amend S-1001 keeps the signed snapshot untouched', JSON.stringify(amend.json).slice(0, 240));

const badAmend = await call('/api/stops/S-1004/amend', {
  method: 'POST', cookie: anitha.cookie, body: { code: 'breaks.meal', reason: 'short' },
});
log(badAmend.status === 400, 'amendment without a real reason is rejected', JSON.stringify(badAmend.json));

// 8. offline sync: complete tag, duplicate retry, bad version, supervisor-only
const eventId = randomUUID();
const syncBody = {
  tablet_id: 'TAB-C2',
  taxonomy_version: 3,
  events: [
    { event_id: eventId, stop_id: 'S-1004', code: 'material.raw', part_number: 'PN-54321', taxonomy_version: 3, client_recorded_at: '2026-11-10T09:00:00+05:30' },
    { event_id: eventId, stop_id: 'S-1004', code: 'material.raw', part_number: 'PN-54321', taxonomy_version: 3 },
    { event_id: randomUUID(), stop_id: 'S-9999', code: 'breaks.meal' },
    { event_id: randomUUID(), stop_id: 'S-1004', code: 'breaks.meal', taxonomy_version: 4 },
    { event_id: randomUUID(), stop_id: 'S-1004', code: 'planned.pm' },
  ],
};
const synced = await call('/api/sync', { method: 'POST', cookie: karthik.cookie, body: syncBody });
log(synced.status === 200 && synced.json.accepted === 1 && synced.json.duplicates === 1 && synced.json.rejected === 3,
  'sync accepts 1, dedupes 1, rejects 3', JSON.stringify(synced.json.results).slice(0, 400));
log(synced.json.results.rejected.some((r) => r.error === 'taxonomy_version_not_published'),
  'v4 tag is rejected until v4 is published');

// 9. audit chain + frozen snapshot still readable
const verify = await call('/api/audit/verify', { cookie: anitha.cookie });
log(verify.json.ok === true && verify.json.checked > 0, 'event hash chain still verifies', JSON.stringify(verify.json));

const frozen = await call('/api/shifts/2026-11-10%23A/signoff', { cookie: anitha.cookie });
log(frozen.status === 200 && frozen.json.amendments.length === 1 && frozen.json.lines.length > 0,
  'frozen snapshot + amendment trail readable', `lines=${frozen.json?.lines?.length} amendments=${frozen.json?.amendments?.length}`);

const report = await call('/api/reports/shift/2026-11-10%23A', { cookie: anitha.cookie });
log(report.status === 200 && report.json.totals.downtime_minutes === 80,
  'shift A still totals 80 min after split/merge', JSON.stringify(report.json.totals));

console.log(`\n${failures === 0 ? 'all action checks passed' : `${failures} check(s) failed`}`);
process.exitCode = failures === 0 ? 0 : 1;
