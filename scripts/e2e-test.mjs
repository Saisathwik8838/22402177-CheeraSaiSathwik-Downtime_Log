/**
 * Fast self-contained automated end-to-end test suite against an isolated temp SQLite DB.
 * Tests S-1001..S-1009: shift-boundary slicing, provisional & supervisor-only tagging,
 * conflict detection, stop split, S-1008+S-1009 merge, offline sync (v3/v4 + conflict),
 * shift sign-off snapshot, post-sign-off amendment + audit trail, and static PWA serving.
 *
 *   npm test
 */
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openDb } from '../src/db/index.js';

const PORT = 18081;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_PATH = path.join(os.tmpdir(), `downtime-e2e-${process.pid}-${Date.now()}.db`);

let failures = 0;
const checks = [];
function assert(ok, name, detail = '') {
  checks.push({ ok: Boolean(ok), name, detail });
  if (!ok) failures += 1;
}

async function waitForServer(proc) {
  for (let i = 0; i < 40; i += 1) {
    if (proc.exitCode !== null) throw new Error(`server exited early with ${proc.exitCode}`);
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 125));
  }
  throw new Error('timed out waiting for server');
}

async function login(pin, tabletId) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pin, tablet_id: tabletId }),
  });
  const cookie = (res.headers.getSetCookie?.()[0] ?? '').split(';')[0];
  return { status: res.status, cookie, json: await res.json() };
}

async function api(urlPath, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

const server = spawn(process.execPath, ['src/server.js'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DB_PATH,
    ALLOW_HTTP: '1',
    LOG_LEVEL: 'silent',
  },
  stdio: 'ignore',
});

try {
  await waitForServer(server);

  // 1. Static PWA assets
  for (const asset of ['/', '/index.html', '/app.js', '/styles.css', '/manifest.json', '/sw.js']) {
    const res = await fetch(`${BASE}${asset}`);
    assert(res.status === 200, `PWA asset ${asset} returns 200`, `got ${res.status}`);
  }

  // 2. Logins
  const ravi = await login('1111', 'TAB-C2');
  const meena = await login('2222', 'TAB-C2');
  const karthik = await login('3333', 'TAB-C2');
  const anitha = await login('4444', 'TAB-C2');
  const suresh = await login('5555', 'TAB-C1');
  assert(
    ravi.status === 200 && anitha.json.user.role === 'supervisor' && suresh.json.user.role === 'manager',
    'PIN logins (1111-5555) authenticate with expected roles',
  );

  // 3. Sample stops S-1001..S-1009 & shift-boundary slicing
  const shiftA = await api('/api/reports/shift/2026-11-10%23A', { cookie: anitha.cookie });
  const shiftB = await api('/api/reports/shift/2026-11-10%23B', { cookie: anitha.cookie });
  const shiftC = await api('/api/reports/shift/2026-11-10%23C', { cookie: anitha.cookie });
  const shiftA2 = await api('/api/reports/shift/2026-11-11%23A', { cookie: anitha.cookie });

  const bS1003 = shiftA.json.boundary_stops.find((b) => b.stop_id === 'S-1003');
  const bS1005 = shiftB.json.boundary_stops.find((b) => b.stop_id === 'S-1005');
  const bS1007 = shiftC.json.boundary_stops.find((b) => b.stop_id === 'S-1007');
  assert(
    shiftA.json.totals.downtime_minutes === 80 &&
      shiftB.json.totals.downtime_minutes === 70 &&
      shiftC.json.totals.downtime_minutes === 50 &&
      shiftC.json.totals.open_stop_count === 1 &&
      shiftA2.json.totals.downtime_minutes === 20,
    'shift-boundary slicing totals: A=80m, B=70m, C=50m (+1 open S-1006), next-day A=20m',
    JSON.stringify({
      A: shiftA.json.totals.downtime_minutes,
      B: shiftB.json.totals.downtime_minutes,
      C: shiftC.json.totals,
      A2: shiftA2.json.totals.downtime_minutes,
    }),
  );
  assert(
    bS1003?.minutes_in_shift === 20 && bS1005?.minutes_in_shift === 30 && bS1007?.minutes_in_shift === 20,
    'boundary stops S-1003 (20/25), S-1005 (30/30), S-1007 (20/20) prorated cleanly',
  );

  // 4. 2-tap provisional tagging, supervisor-only block, and conflict detection
  const tProv = await api('/api/stops/S-1003/tag', {
    method: 'POST',
    cookie: ravi.cookie,
    body: { code: 'material.raw', tablet_id: 'TAB-C2' },
  });
  assert(
    tProv.status === 201 && tProv.json.provisional === true && tProv.json.status === 'tagged_incomplete',
    'provisional tag on S-1003 allowed without PN-#####',
    JSON.stringify(tProv.json),
  );

  const tSupOnly = await api('/api/stops/S-1004/tag', {
    method: 'POST',
    cookie: ravi.cookie,
    body: { code: 'planned.pm', tablet_id: 'TAB-C2' },
  });
  assert(
    tSupOnly.status === 422 && tSupOnly.json.error === 'invalid_tag',
    'operator blocked from Planned maint / No prod (planned.pm)',
  );

  const tConflict = await api('/api/stops/S-1003/tag', {
    method: 'POST',
    cookie: meena.cookie,
    body: { code: 'breakdown.mechanical', tablet_id: 'TAB-C2' },
  });
  assert(
    tConflict.status === 201 && tConflict.json.conflict === true && tConflict.json.status === 'conflict',
    'conflicting tag on S-1003 flagged without overwriting Ravi',
    JSON.stringify(tConflict.json),
  );

  // 5. Stop split (reject non-distinct, accept distinct crossing boundary)
  const sameSplit = await api('/api/stops/S-1003/split', {
    method: 'POST',
    cookie: anitha.cookie,
    body: {
      segments: [
        { start: '2026-11-10T13:40:00+05:30', end: '2026-11-10T14:05:00+05:30', code: 'breakdown.mechanical' },
        { start: '2026-11-10T14:05:00+05:30', end: '2026-11-10T14:25:00+05:30', code: 'breakdown.mechanical' },
      ],
    },
  });
  assert(sameSplit.status === 422, 'split rejects identical reasons');

  const split = await api('/api/stops/S-1003/split', {
    method: 'POST',
    cookie: anitha.cookie,
    body: {
      segments: [
        { start: '2026-11-10T13:40:00+05:30', end: '2026-11-10T14:05:00+05:30', code: 'breakdown.mechanical' },
        { start: '2026-11-10T14:05:00+05:30', end: '2026-11-10T14:25:00+05:30', code: 'material.raw', part_number: 'PN-12345' },
      ],
    },
  });
  assert(
    split.status === 201 && split.json.segments.length === 2,
    'S-1003 split into 25m breakdown.mechanical + 20m material.raw',
  );

  // 6. Merge S-1008 + S-1009
  const merge = await api('/api/stops/merge', {
    method: 'POST',
    cookie: anitha.cookie,
    body: { stop_ids: ['S-1008', 'S-1009'], code: 'tooling.scheduled' },
  });
  assert(
    merge.status === 201 && merge.json.survivor_stop_id === 'S-1008' && merge.json.minutes === 41,
    'S-1008 + S-1009 merged into 41 min tooling.scheduled',
    JSON.stringify(merge.json),
  );

  // 7. Offline sync + v3/v4 compatibility + conflict flag
  const offlineId = randomUUID();
  const sync1 = await api('/api/sync', {
    method: 'POST',
    cookie: karthik.cookie,
    body: {
      tablet_id: 'TAB-C2',
      taxonomy_version: 3,
      events: [
        { event_id: offlineId, stop_id: 'S-1004', code: 'material.raw', part_number: 'PN-54321', taxonomy_version: 3 },
        { event_id: offlineId, stop_id: 'S-1004', code: 'material.raw', part_number: 'PN-54321', taxonomy_version: 3 },
        { event_id: randomUUID(), stop_id: 'S-1004', code: 'breaks.meal', taxonomy_version: 4 },
      ],
    },
  });
  assert(
    sync1.status === 200 && sync1.json.accepted === 1 && sync1.json.duplicates === 1 && sync1.json.rejected === 1,
    'offline sync accepts v3 tag, dedupes retry, rejects unpublished v4',
  );

  // Simulate v4 publish (cloning active v3 codes + adding v4 code + map) while tablet C2 still has queued v3 tag that collides on S-1004
  const db = openDb(DB_PATH);
  db.prepare("INSERT INTO taxonomy_versions (version, status, effective_at_utc, checksum, notes, created_at_utc) VALUES (4, 'published', '2026-11-10T08:30:00Z', 'v4chk', 'v4', '2026-11-10T08:30:00Z')").run();
  db.prepare(
    `INSERT INTO reason_codes (version, code, parent_code, label, group_label, sort_order, requires_comment, requires_part_number, supervisor_only, retired)
     SELECT 4, code, parent_code, label, group_label, sort_order, requires_comment, requires_part_number, supervisor_only, retired
       FROM reason_codes WHERE version = 3`,
  ).run();
  db.prepare("INSERT INTO reason_codes (version, code, parent_code, label, sort_order) VALUES (4, 'tooling.calibration', 'tooling', 'Calibration', 25)").run();
  db.prepare("INSERT INTO taxonomy_code_map (from_version, from_code, to_version, to_code) VALUES (3, 'tooling.offset', 4, 'tooling.calibration')").run();
  db.close();

  const sync2 = await api('/api/sync', {
    method: 'POST',
    cookie: meena.cookie,
    body: {
      tablet_id: 'TAB-C2',
      taxonomy_version: 3,
      events: [{ event_id: randomUUID(), stop_id: 'S-1004', code: 'tooling.offset', taxonomy_version: 3 }],
    },
  });
  assert(
    sync2.status === 200 &&
      sync2.json.accepted === 1 &&
      sync2.json.taxonomy_version === 4 &&
      sync2.json.taxonomy_update?.code_map?.length === 1 &&
      sync2.json.conflicts.some((c) => c.stop_id === 'S-1004'),
    'v3 event synced after v4 rollout returns code_map and conflict flag on S-1004',
    JSON.stringify(sync2.json),
  );

  // 8. Shift sign-off & post-sign-off amendment + audit trail
  const signoff = await api('/api/shifts/signoff', {
    method: 'POST',
    cookie: anitha.cookie,
    body: { shift_id: '2026-11-10#A' },
  });
  assert(
    signoff.status === 201 && signoff.json.immutable === true && Boolean(signoff.json.snapshot_hash),
    'shift 2026-11-10#A signed off with immutable hash',
  );

  const badAmend = await api('/api/stops/S-1001/amend', {
    method: 'POST',
    cookie: anitha.cookie,
    body: { code: 'breaks.meal', reason: 'too short' },
  });
  assert(badAmend.status === 400, 'post-sign-off amendment requires >=10 char reason');

  const amend = await api('/api/stops/S-1001/amend', {
    method: 'POST',
    cookie: anitha.cookie,
    body: { code: 'breaks.meal', reason: 'Operator verified break reason at morning review' },
  });
  assert(
    amend.status === 201 &&
      amend.json.snapshot_unchanged === true &&
      amend.json.old_value?.reason_code !== amend.json.new_value?.reason_code &&
      amend.json.changed_by?.id === 'u-anitha' &&
      Boolean(amend.json.reason) &&
      Boolean(amend.json.timestamp),
    'post-sign-off amendment preserves snapshot and logs old_value/new_value/changed_by/reason/timestamp',
    JSON.stringify(amend.json),
  );

  const frozen = await api('/api/shifts/2026-11-10%23A/signoff', { cookie: suresh.cookie });
  const verify = await api('/api/audit/verify', { cookie: suresh.cookie });
  assert(
    frozen.status === 200 &&
      frozen.json.signoff.snapshot_hash === signoff.json.snapshot_hash &&
      frozen.json.amendments.length === 1 &&
      verify.json.ok === true,
    'frozen snapshot unchanged, amendment trail & hash chain verified',
    JSON.stringify({ frozen: frozen.json, verify: verify.json }),
  );
} finally {
  if (server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try { rmSync(`${DB_PATH}${suffix}`, { force: true }); } catch { /* ignore */ }
  }
}

for (const c of checks) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok || !c.detail ? '' : ` -> ${c.detail}`}`);
}
console.log(`\n${checks.length - failures}/${checks.length} checks passed`);
process.exitCode = failures === 0 ? 0 : 1;
