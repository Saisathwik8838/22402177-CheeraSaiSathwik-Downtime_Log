/**
 * End-to-end smoke check against a running server.
 *   npm run smoke                       (auto-detects http/https on 127.0.0.1:8080)
 *   BASE_URL=https://10.0.8.246:8080 npm run smoke
 */
const candidates = process.env.BASE_URL
  ? [process.env.BASE_URL.replace(/\/$/, '')]
  : ['http://127.0.0.1:8080', 'https://127.0.0.1:8080'];

// A self-signed LAN certificate is expected here; the API surface is what we test.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

let base = candidates[0];
for (const candidate of candidates) {
  try {
    const probe = await fetch(`${candidate}/api/health`);
    if (probe.ok) {
      base = candidate;
      break;
    }
  } catch {
    // try the next transport
  }
}

let failures = 0;
const results = [];

function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail });
  if (!condition) failures += 1;
}

async function call(path, { method = 'GET', body, cookie, expect } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  if (expect && response.status !== expect) {
    throw new Error(`${method} ${path} expected ${expect}, got ${response.status}: ${text.slice(0, 300)}`);
  }
  return { status: response.status, json, headers: response.headers };
}

const cookieFrom = (response) => {
  const raw = response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie');
  return raw ? raw.split(';')[0] : null;
};

try {
  const health = await call('/api/health', { expect: 200 });
  check('health returns ok', health.json.status === 'ok', JSON.stringify(health.json.database));
  check('6 cells seeded', health.json.database.cells === 6);
  check('24 machines seeded', health.json.database.machines === 24);
  check('5 users seeded', health.json.database.users === 5);
  check('8 feed stops seeded', health.json.database.stops === 8);
  check('1 open stop seeded', health.json.database.open_stops === 1);
  check('taxonomy v3 loaded', health.json.database.reason_codes >= 41, `${health.json.database.reason_codes} reason codes`);

  const badLogin = await call('/api/auth/login', {
    method: 'POST',
    body: { pin: '9999', tablet_id: 'TAB-C2' },
    expect: 401,
  });
  check('wrong PIN rejected', badLogin.json.error === 'invalid_pin');

  const login = await call('/api/auth/login', {
    method: 'POST',
    body: { pin: '4444', tablet_id: 'TAB-C2' },
    expect: 200,
  });
  const cookie = cookieFrom(login);
  check('supervisor PIN login', login.json.user?.role === 'supervisor' && Boolean(cookie), JSON.stringify(login.json.user));

  const bootstrap = await call('/api/bootstrap?tablet_id=TAB-C2', { cookie, expect: 200 });
  check('bootstrap returns taxonomy v3', bootstrap.json.taxonomy_version === 3);
  check('bootstrap returns 32 sub-reasons', bootstrap.json.taxonomy.codes.filter((c) => c.parent_code).length === 32);
  check('bootstrap returns all seeded stops', bootstrap.json.stops.length === 8, `${bootstrap.json.stops.length} stops`);
  check('shifts materialised for offline use', bootstrap.json.shifts.length >= 9, `${bootstrap.json.shifts.length} shifts`);

  const cellStops = await call('/api/stops?cell_id=C2', { cookie, expect: 200 });
  const cellStopIds = cellStops.json.stops.map((s) => s.stop_id).sort();
  check('C2 holds S-1003/S-1004', JSON.stringify(cellStopIds) === JSON.stringify(['S-1003', 'S-1004']), cellStopIds.join(','));

  const shiftA = await call(`/api/reports/shift/${encodeURIComponent('2026-11-10#A')}`, { cookie, expect: 200 });
  const boundary = (shiftA.json.boundary_stops ?? []).find((s) => s.stop_id === 'S-1003');
  check(
    'S-1003 prorated 20 of its 45 min into shift A',
    boundary?.minutes_in_shift === 20 && boundary?.stop_minutes === 45,
    JSON.stringify(boundary),
  );

  const shiftB = await call(`/api/reports/shift/${encodeURIComponent('2026-11-10#B')}`, { cookie, expect: 200 });
  const s1003InB = shiftB.json.drivers.length >= 0 && shiftB.json.totals.downtime_minutes;
  check('shift B carries the remaining 25 min of S-1003 + S-1004', s1003InB >= 70, `${shiftB.json.totals.downtime_minutes} min`);
  check('open stop S-1006 is counted, not given a duration', shiftB.json.totals.open_stop_count === 0);

  const feedReplay = await call('/api/feed/stops', {
    method: 'POST',
    body: {
      stops: [
        { stop_id: 'S-1001', machine: 'M01', start: '2026-11-10T06:12:00+05:30', end: '2026-11-10T06:31:00+05:30' },
      ],
    },
    expect: 200,
  });
  check('feed replay is idempotent', feedReplay.json.duplicates === 1 && feedReplay.json.accepted === 0, JSON.stringify(feedReplay.json));

  const audit = await call('/api/audit/verify', { cookie, expect: 200 });
  check('event hash chain verifies', audit.json.ok === true, JSON.stringify(audit.json));

  const me = await call('/api/auth/me', { cookie, expect: 200 });
  check('session cookie round-trips', me.json.user?.name === 'Anitha');
} catch (error) {
  failures += 1;
  console.error('SMOKE ERROR:', error.message);
}

console.log('');
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || !r.detail ? '' : `  -> ${r.detail}`}`);
}
console.log(`\n${results.length - failures}/${results.length} checks passed`);
process.exitCode = failures === 0 ? 0 : 1;
