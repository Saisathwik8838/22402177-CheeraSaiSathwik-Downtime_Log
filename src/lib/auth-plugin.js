import { readSession } from './session.js';

/**
 * Auth plugin: `app.authenticate` rejects anonymous callers, `app.requireRole`
 * additionally enforces the supervisor/manager powers from DESIGN.md D3.
 */
export async function authPlugin(app) {
  app.decorateRequest('session', null);
  app.decorateRequest('user', null);

  app.decorate('authenticate', async (request, reply) => {
    const session = readSession(request);
    if (!session) {
      return reply.code(401).send({ error: 'unauthorized', message: 'PIN login required' });
    }

    const user = app.db
      .prepare('SELECT id, name, role, active FROM users WHERE id = ?')
      .get(session.uid);

    if (!user || !user.active) {
      return reply.code(401).send({ error: 'unauthorized', message: 'user no longer active' });
    }

    request.session = session;
    request.user = user;
  });

  app.decorate('requireRole', (...roles) => async (request, reply) => {
    await app.authenticate(request, reply);
    if (reply.sent) return;
    if (!roles.includes(request.user.role)) {
      return reply.code(403).send({
        error: 'forbidden',
        message: `requires role: ${roles.join(' or ')}`,
      });
    }
  });
}
