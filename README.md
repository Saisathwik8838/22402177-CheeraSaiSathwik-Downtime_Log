# Unit-2 Downtime Log — Backend

Offline-capable downtime capture for 24 CNC machines across 6 cells, 3 IST shifts.
The machine feed owns stop timing; operators only attach reasons. This repository
currently contains the **backend vertical slice**: SQLite schema, seeded reference
data, event log, projections and the HTTP API on `:8080`. The PWA shell is next.

Read [DESIGN.md](DESIGN.md) for the architecture and the four Section C decisions,
and [ASSUMPTIONS.md](ASSUMPTIONS.md) for stack/runtime/edge-case choices.

## Run it

Requires Node.js 20+ (tested on 24).

```bash
npm install
npm start            # http://localhost:8080, seeds itself on first boot
npm run smoke        # 20 read-path checks against the running server
npm run test:actions # 14 write-path checks (tag/split/merge/signoff/amend/sync)
```

On first boot the database is created at `data/downtime.db` and seeded with:

| Data | Count |
|---|---|
| Plant / cells / machines / tablets | 1 / 6 / 24 / 6 |
| Users (PINs from the brief) | 5 |
| Taxonomy v3 (9 reasons + 32 sub-reasons) | 41 |
| Feed stops S-1001…S-1009 (incl. open S-1006) | 8 |

Useful scripts:

```bash
npm run db:reset     # stop the server first, then delete and re-seed the DB
npm run db:seed      # seed only if empty
npm run db:inspect   # print tables, taxonomy, stops and prorated shift totals
npm run test:actions # needs a freshly seeded DB (it mutates stops and signs off a shift)
npm run cert         # self-signed HTTPS cert for the LAN (openssl required)
```

`npm start` serves HTTPS automatically when `certs/server.key` and `certs/server.crt`
exist; otherwise it falls back to HTTP with a warning. `localhost` is a secure context,
so the PWA installs without trusting a certificate during grading.

| Env var | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | listen port |
| `HOST` | `0.0.0.0` | bind address (LAN exposes the tablets) |
| `DB_PATH` | `data/downtime.db` | SQLite file |
| `SESSION_SECRET` | generated into `data/session.secret` | cookie signing key |
| `ALLOW_HTTP` | unset | force HTTP even when certs exist (localhost dev) |
| `TLS_KEY` / `TLS_CERT` | `certs/server.key` / `.crt` | certificate paths |
| `LOG_LEVEL` | `info` | pino level |

## What is seeded

Taxonomy v3 is committed as data, not code: `taxonomy_versions` + `reason_codes`
with `requires_comment`, `requires_part_number` and `supervisor_only` flags, plus
v1→v4 evolution left to new rows and a `taxonomy_code_map`.

Stops follow the brief exactly (IST, converted to UTC on write):

| Stop | Machine | Interval (IST) | Note |
|---|---|---|---|
| S-1001 | M01 | 06:12–06:31 | |
| S-1003 | M05 | 13:40–14:25 | crosses A→B, 20/25 min split |
| S-1004 | M05 | 14:25–14:40 | contiguous with S-1003 |
| S-1005 | M09 | 21:30–22:30 | crosses B→C, 30/30 min split |
| S-1006 | M09 | 22:50–open | `end: null`, excluded from duration |
| S-1007 | M13 | 05:40–06:20 (+1d) | C→A, 20/20 min split |
| S-1008 | M21 | 10:00–10:03 | blip, merge candidate |
| S-1009 | M21 | 10:03–10:41 | merge candidate |

Prorated shift totals after seeding: A `2026-11-10` = 80 min, B = 70 min,
C = 50 min (+1 open), A `2026-11-11` = 20 min.

## API

All routes except `/api/health` and `/api/feed/stops` require the PIN session cookie
(`POST /api/auth/login`). Roles: operator, supervisor, manager.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | liveness + row counts |
| POST | `/api/auth/login` | `{ pin, tablet_id }` → HttpOnly signed session |
| POST | `/api/auth/logout` | clear session |
| GET | `/api/auth/me` | current session |
| GET | `/api/bootstrap?tablet_id=TAB-C2` | taxonomy snapshot + cell stops + shifts + users + server clock |
| GET | `/api/stops?cell_id=C2` | stop list with tag status |
| GET | `/api/stops/:stopId` | stop + tags + segments |
| POST | `/api/stops/:stopId/tag` | 2-tap tag; provisional when extras are omitted; conflict flag |
| POST | `/api/stops/:stopId/split` | supervisor splits into two consecutive reasoned segments |
| POST | `/api/stops/merge` | supervisor merges adjacent stops on one machine |
| POST | `/api/stops/:stopId/amend` | post-sign-off correction (reason required, snapshot untouched) |
| POST | `/api/feed/stops` | idempotent feed ingest (`{ stops: [...] }` or array) |
| GET | `/api/feed/rejects` | malformed feed rows |
| GET | `/api/shifts?date=2026-11-10` | shift ids (e.g. `2026-11-10#B`) |
| GET | `/api/reports/shift/:shiftId` | prorated totals, coverage, drivers, boundary stops |
| POST | `/api/sync` | offline batch: idempotent, version-stamped, returns conflicts |
| POST | `/api/shifts/signoff` | immutable hashed shift snapshot (supervisor+) |
| GET | `/api/shifts/:shiftId/signoff` | frozen snapshot, lines and amendment trail |
| GET | `/api/audit/verify` | recompute the event hash chain (supervisor+) |
| GET | `/api/audit/events` | recent append-only events (supervisor+) |

Quick check:

```bash
curl -c cookies.txt -H 'content-type: application/json' \
  -d '{"pin":"4444","tablet_id":"TAB-C2"}' http://localhost:8080/api/auth/login
curl -b cookies.txt 'http://localhost:8080/api/reports/shift/2026-11-10%23B'
```

## Layout

```
src/
  server.js              Fastify bootstrap, TLS selection, graceful shutdown
  config.js              env + paths + thresholds
  db/schema.sql          reference tables, event log, projections, append-only triggers
  db/seed-data.js        brief data (cells, machines, users, taxonomy v3, stops)
  db/seed.js             transactional auto-seed
  domain/taxonomy.js     version lookup + inherited tag validation rules
  domain/events.js       append-only hash chain + verify
  domain/projections.js  stop_current, shift allocation, derived refresh
  domain/reports.js      prorated shift report
  routes/               health, auth, bootstrap, feed, stops, reports
scripts/                reset/seed/inspect, smoke test, cert generation
```

## Not built yet

The PWA shell and service worker, the supervisor review queue UI, the manager
live dashboard, and Excel/PDF exports. All write endpoints exist, so the next
slice is the offline client, not the API.
