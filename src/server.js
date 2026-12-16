import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';

import { config } from './config.js';
import { openDb } from './db/index.js';
import { ensureSeeded, seedSummary } from './db/seed.js';
import { authPlugin } from './lib/auth-plugin.js';
import { registerRoutes } from './routes/index.js';

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? 'info' },
  bodyLimit: 1024 * 1024,
  ...(config.tls ? { https: { ...config.tls, allowHTTP1: true } } : {}),
});

app.decorate('db', openDb(config.dbPath));

const seedState = ensureSeeded(app.db, app.log);

await app.register(cookie, { secret: config.sessionSecret });
// Decorators live on the root instance, so apply the plugin directly rather than
// registering it (register would scope `authenticate` to a child context).
await authPlugin(app);

app.setErrorHandler((error, request, reply) => {
  const status = error.statusCode ?? 500;
  if (status >= 500) {
    request.log.error({ err: error }, 'request failed');
    return reply.code(status).send({ error: 'internal_error', message: 'unexpected server error' });
  }
  return reply.code(status).send({
    error: error.code ?? 'request_error',
    message: error.message,
  });
});

if (existsSync(config.publicDir)) {
  await app.register(fastifyStatic, { root: config.publicDir, prefix: '/' });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({ error: 'not_found', message: `no route for ${request.url}` });
    }
    return reply.sendFile('index.html');
  });
} else {
  app.get('/', async () => ({
    service: 'Unit-2 downtime log API',
    status: 'ok',
    docs: [
      'GET  /api/health',
      'POST /api/auth/login            { pin, tablet_id }',
      'GET  /api/bootstrap?tablet_id=TAB-C2',
      'GET  /api/stops?cell_id=C2',
      'GET  /api/stops/:stopId',
      'POST /api/feed/stops            { stops: [...] }',
      'GET  /api/shifts?date=2026-11-10',
      'GET  /api/reports/shift/2026-11-10#B',
      'GET  /api/audit/verify',
    ],
    note: 'PWA shell not built yet; API-first vertical slice.',
  }));
}

await registerRoutes(app);

const address = await app.listen({ port: config.port, host: config.host });
const summary = seedSummary(app.db);

const databaseLine = `sqlite  ${config.dbPath} (wal)`;
const seedLine = `${summary.cells} cells / ${summary.machines} machines / ${summary.users} users / ${summary.stops} stops (${summary.open_stops} open) / ${summary.reason_codes} reason codes`;

console.log('');
console.log('Unit-2 Downtime Log');
console.log(`  listening   ${address}  ${config.isTls ? '(https)' : '(http - run `npm run cert` for https)'}`);
console.log(`  database    ${databaseLine}`);
console.log(`  seeded      ${seedLine}${seedState.seeded ? '  <- fresh' : ''}`);
console.log('');

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    app.db.close();
    process.exit(0);
  });
}
