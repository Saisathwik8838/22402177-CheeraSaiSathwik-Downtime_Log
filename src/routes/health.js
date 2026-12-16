import { config } from '../config.js';

export default async function healthRoutes(app) {
  app.get('/api/health', async () => {
    const count = (table) => app.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
    return {
      status: 'ok',
      api_version: '0.1.0',
      server_time_utc: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      server_epoch_ms: Date.now(),
      transport: config.isTls ? 'https' : 'http',
      database: {
        path: config.dbPath,
        wal: app.db.pragma('journal_mode', { simple: true }),
        cells: count('cells'),
        machines: count('machines'),
        users: count('users'),
        stops: count('stops'),
        open_stops: app.db.prepare('SELECT COUNT(*) AS count FROM stops WHERE end_utc IS NULL').get().count,
        reason_codes: count('reason_codes'),
        taxonomy_versions: count('taxonomy_versions'),
        events: count('events'),
      },
    };
  });
}
