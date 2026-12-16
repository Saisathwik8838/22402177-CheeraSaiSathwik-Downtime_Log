import { isWellFormedPin, verifyPin } from '../lib/pins.js';
import { clearSessionCookie, readSession, setSessionCookie } from '../lib/session.js';
import { latestPublishedVersion } from '../domain/taxonomy.js';
import { toUtcIso } from '../lib/time.js';

const LOCKOUT_WINDOW_MS = 5 * 60 * 1000;
const LOCKOUT_MAX_FAILURES = 5;

function clientKey(request, tabletId) {
  return tabletId || request.ip || 'unknown';
}

function recentFailureCount(app, key) {
  const since = toUtcIso(Date.now() - LOCKOUT_WINDOW_MS);
  return app.db
    .prepare(
      `SELECT COUNT(*) AS count FROM auth_attempts
        WHERE tablet_id = ? AND ok = 0 AND at_utc >= ?`,
    )
    .get(key, since).count;
}

function recordAttempt(app, key, userId, ok) {
  app.db
    .prepare('INSERT INTO auth_attempts (tablet_id, user_id, at_utc, ok) VALUES (?, ?, ?, ?)')
    .run(key, userId ?? null, toUtcIso(Date.now()), ok ? 1 : 0);
}

export default async function authRoutes(app) {
  app.post('/api/auth/login', async (request, reply) => {
    const { pin, tablet_id: tabletId } = request.body ?? {};

    if (!isWellFormedPin(pin)) {
      return reply.code(400).send({ error: 'bad_request', message: 'PIN must be 4 digits' });
    }

    const key = clientKey(request, tabletId);
    const failures = recentFailureCount(app, key);
    if (failures >= LOCKOUT_MAX_FAILURES) {
      return reply.code(429).send({
        error: 'locked_out',
        message: 'too many failed PIN attempts, try again in a few minutes',
        window_seconds: LOCKOUT_WINDOW_MS / 1000,
      });
    }

    // Verify against every active user so response time does not leak which PIN matched.
    const users = app.db.prepare('SELECT * FROM users WHERE active = 1').all();
    let matched = null;
    for (const user of users) {
      if (verifyPin(pin, user.pin_hash)) matched = user;
    }

    if (!matched) {
      recordAttempt(app, key, null, false);
      return reply.code(401).send({
        error: 'invalid_pin',
        message: 'PIN not recognised',
        attempts_remaining: Math.max(0, LOCKOUT_MAX_FAILURES - failures - 1),
      });
    }

    recordAttempt(app, key, matched.id, true);
    if (tabletId) {
      const tablet = app.db.prepare('SELECT id, cell_id FROM tablets WHERE id = ?').get(tabletId);
      if (tablet) request.log.info({ tablet: tablet.id, cell: tablet.cell_id }, 'tablet login');
    }

    const session = setSessionCookie(reply, matched, tabletId);

    return {
      user: { id: matched.id, name: matched.name, role: matched.role },
      tablet_id: tabletId ?? null,
      taxonomy_version: latestPublishedVersion(app.db),
      server_time_utc: toUtcIso(Date.now()),
      expires_at_utc: toUtcIso(session.exp),
    };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get('/api/auth/me', async (request, reply) => {
    const session = readSession(request);
    if (!session) {
      return reply.code(401).send({ error: 'unauthorized', message: 'PIN login required' });
    }
    const user = app.db
      .prepare('SELECT id, name, role FROM users WHERE id = ? AND active = 1')
      .get(session.uid);
    if (!user) {
      return reply.code(401).send({ error: 'unauthorized', message: 'user no longer active' });
    }
    return { user, tablet_id: session.tab ?? null, expires_at_utc: toUtcIso(session.exp) };
  });
}
