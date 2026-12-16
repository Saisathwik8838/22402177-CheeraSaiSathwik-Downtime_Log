# ASSUMPTIONS

## Stack choice
| Layer | Choice | Why |
|---|---|---|
| Runtime | Node.js 20 LTS (built/tested on 24) | single process on :8080, no build step for the server |
| HTTP | Fastify 5 | small, fast, schema validation for the sync/ingest endpoints |
| DB | SQLite 3 via better-sqlite3, WAL | one box, zero services, transactional event log, restart-safe; 24 machines is nowhere near its ceiling |
| Client | vanilla ES2017 modules + service worker + IndexedDB | no bundler/CDN; <100 KB; works on old Chrome and 2 GB RAM |
| PIN hashing | scrypt (`node:crypto`) | no native build step on the plant box; Argon2id would add a compile dependency for no gain at 4-digit PINs |
| TLS | self-signed cert in `./certs` via `npm run cert` | HTTPS-only on :8080; localhost remains a secure context for grading |
| Docker | optional compose | convenience only; `npm start` is the supported path |

Rejected: Postgres/Redis (extra services for a 90-minute slice), React/Next (payload + build risk on 2018 tablets), localStorage for the outbox (no transactions, no durability), storing PIN hashes on tablets (violates "zero sensitive data").

## Runtime assumptions
- The server box is the clock authority. Store UTC, display IST (+05:30, no DST).
- The machine feed is ground truth for `start`/`end`. Reasons are human; timing is not.
- Feed arrives via `POST /api/feed/stops` (idempotent on `stop_id`) and/or the auto-seeded sample data.
- "Business date" = the date the shift started; Shift C (22:00–06:00) belongs to the date it began.
- Tablets have Chrome ≥ 70, IndexedDB, service workers; one shared tablet per cell; a user may tag from any tablet.
- Device clock skew is expected up to a few minutes; **downtime durations never depend on device clocks**.
- Evaluators may use either `https://<lan-ip>:8080` with the self-signed cert or `http://localhost:8080` (secure context).
- The reason-code table in the brief PDF extracts with visually misaligned columns. v3 is read as: Machine breakdown {Mechanical, Electrical, Hydraulic/coolant, Spindle/axis, Controller/software; comment for Controller/software}; Tooling {Scheduled tool change, Tool broken, Tool offset adj, Waiting for tool room; comment for Tool broken}; Changeover/setup {New job setup, Fixture change, Program loading & first-piece}; Waiting for material {Raw material unavailable, Fixtures/gauges, Quality clearance, Wrong location; `PN-#####` required}; Waiting for people {Operator absent, Waiting for supervisor/maintenance/programmer}; Program/drawing {Drawing missing/wrong rev, Program error, Customer approval; comment}; Quality hold/Safety {Quality: 1st-piece/inspector/rework, Safety: near miss/injury/inspection; comment}; Breaks {Tea/meal, Shift handover, Safety briefing}; Planned maint/No prod {PM/Calibration/Cleaning, No order/Holiday/Trial run} — supervisor-only.

## Edge-case handling
| Case | Handling |
|---|---|
| **Open stop** (`end: null`, S-1006) | `status=open`; excluded from closed-stop duration totals; UI shows "ongoing since"; any provisional age uses the last feed heartbeat, never `now`; sign-off records `open_stop_count`; closing minutes arrive later as an amendment |
| **Zero/tiny-duration blip** (<60 s) | retained, flagged `is_blip`; excluded from the Pareto of drivers, included in lost minutes |
| **Contiguous blips** (S-1008 10:00–10:03 + S-1009 10:03–10:41) | offered as a one-tap merge suggestion when same machine and gap ≤ 5 min; merge is an event, originals kept |
| **Shift-crossing stop** (S-1003/1005/1007) | prorated segment allocation across shifts; stop counted once in the "events" view under its start shift |
| **Overlapping stops, same machine** | flagged `overlap`, needs review; projections clip, nothing deleted |
| **Negative or absurd duration** (> 18 h) | rejected at ingest (422) into `feed_rejects` |
| **Clock skew** > 120 s | event accepted and flagged `time_untrusted`; ordered by `server_received_at`; audit shows client time + measured offset |
| **Duplicate sync / flaky retry / double tap** | idempotent `event_id`; server replies `duplicate`; per-stop write lock in IndexedDB |
| **Two operators tag one stop** | both kept; `conflict` status; excluded from drivers until a supervisor resolves or splits |
| **Unknown/retired reason code at sync** | accepted with its original version; mapped via `code_map` for reporting; listed in review |
| **Tag arrives after sign-off** | `AMENDMENT_APPLIED` with before/after/why; snapshot untouched |
| **Tablet wiped with unsynced events** | accepted data loss; mitigated by auto-sync on every online transition, persistent banner, "export outbox" |
| **PIN brute force** | 5 attempts / 5 min lockout per tablet; PINs scrypt-hashed server-side only |

## Scope priorities for the 90-minute vertical slice
**P0 — must demo end-to-end**
1. Feed seed (all 8 sample stops incl. S-1006 open) + PIN login + per-cell stop list
2. Two-tap tagging with conditional extras
3. Offline tagging via outbox, then reconnect sync showing accepted/duplicate/rejected
4. Ravi-vs-Meena conflict surfaced, never silently overwritten
5. Split (40 min → 15 + 25) and merge (S-1008 + S-1009)
6. Sign-off snapshot → post-sign-off amendment → `audit/verify` passes
7. Manager dashboard: top drivers, coverage %, frozen vs current

**P1** — review queue UI, amendment history screen, open-stop aging badge, v4 loader with `code_map`.
**P2 / explicitly not done** — exports, multi-plant UI, i18n, push, admin CRUD for users.

## Open questions I would ask in a real kickoff
1. Do KPI owners want stop minutes prorated across shifts, or the whole stop on its start shift? (I ship both; prorated is the default.)
2. Is there a time cutoff for amending a signed-off shift? (I allow supervisor/manager indefinitely, always logged.)
3. `tagged %` denominator: closed-stop minutes, or all machine minutes? (Assumed closed-stop minutes.)
4. Blip (60 s) and merge-gap (5 min) thresholds are guesses, not briefed numbers.
5. v4's actual change list is unknown by design; I ship the loader and mapping mechanism, not guessed v4 codes.
