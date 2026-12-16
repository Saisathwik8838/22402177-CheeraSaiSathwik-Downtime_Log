# DECISIONS

## What works / what partly works / what I did not do

**What works**
- Full SQLite schema + append-only triggers on `events`, `signoff_lines`, `amendments`, `shift_signoffs`, and `audit_chain`.
- Auto-seed of Unit-2 (`C1`–`C6`, `M01`–`M24`, `TAB-C1`–`TAB-C6`, 5 PIN users `1111`–`5555`, taxonomy v3 with 9 reasons / 32 sub-reasons, stops `S-1001`–`S-1009` including open `S-1006`).
- All write & read endpoints: PIN auth + lockout, `/api/bootstrap`, `/api/feed/stops`, `/api/stops/:stopId/tag` (provisional tagging + supervisor-only enforcement + conflict flagging), `/split` (2 consecutive distinct segments), `/merge` (`S-1008` + `S-1009`), `/api/sync` (idempotent `event_id`, v3/v4 taxonomy compatibility + `taxonomy_code_map`, conflict detection), `/api/shifts/signoff` (immutable hashed snapshot), `/api/stops/:stopId/amend` (snapshot preserved untouched, full audit record), prorated shift reports, and `/api/audit/verify`.
- Lightweight zero-build static PWA in `public/` (`~60 KB` total): `>=56px` glove-friendly PIN pad and cell buttons (`C1`–`C6`), 2-tap operator tagging with optional extra inputs, visible Online/Offline banner, zero-PII `localStorage` queue + `Sync Now`, Service Worker app-shell caching, Supervisor workbench, and 15s auto-refreshing Manager live view.
- Self-contained fast automated E2E test suite (`npm test` / `scripts/e2e-test.mjs`).

**What partly works**
- `shift_alloc` is recomputed in full on write/sync; fast at Unit-2 volume (~24 machines) but would need per-stop incremental updates at multi-thousand-stop scale.
- Offline operator outbox uses `localStorage` (`dl_offline_queue_v1`) rather than IndexedDB to minimize client complexity and bundle size; suitable for tens of queued events per shift, though IndexedDB would scale better for large media/payloads.
- Pre-sign-off conflicts are resolved via Split (`/api/stops/:stopId/split`) or post-sign-off via Amend (`/api/stops/:stopId/amend`); single-winner pre-sign-off resolution without splitting is not exposed as a separate route.
- HTTPS runs with a self-signed certificate (`npm run cert`); LAN tablet CA trust distribution/rotation is manual.

**What I did not do**
- Dedicated `POST /api/stops/:stopId/resolve` endpoint for `CONFLICT_RESOLVED` (event type exists in `events.js`; split and post-sign-off amend cover resolution).
- PDF/Excel report export, push notifications, multi-plant admin UI, and i18n.
- Client-side storage of PINs or user identity lists (`users` is intentionally omitted from `localStorage` and `sw.js` caches).

## ADRs

### ADR-1 — SQLite + append-only event log, not mutating rows
**Decision:** `stops` (machine feed truth) and `events` (human actions) are the sources of truth; `stop_current`, `stop_segments`, and `shift_alloc` are rebuildable projections.
**Alternatives:** Direct `UPDATE`s on a `stops.reason` column with per-field audit triggers.
**Why:** Preserves multi-operator conflicts, non-destructive split/merge, frozen shift snapshots, and a hash-chained audit trail with SQLite `BEFORE UPDATE`/`BEFORE DELETE` triggers.
**Revisit if:** Multi-plant concurrent write throughput exceeds single-node SQLite.

### ADR-2 — scrypt via `node:crypto` + HttpOnly cookies
**Decision:** PINs are scrypt-hashed server-side only; sessions live in HMAC-signed HttpOnly cookies (`dl_session`).
**Alternatives:** `argon2` native module, JWTs in `localStorage`.
**Why:** Zero native build dependencies on the plant box and zero credentials or PII persisted on shared shop-floor tablets.
**Revisit if:** Replacing shop-floor PINs with enterprise SSO.

### ADR-3 — Server clock authority + interval-anchored durations
**Decision:** Feed timestamps (`start_utc`, `end_utc`) own stop duration; server stamps `server_received_at_utc` and measures `clock_skew_ms` without trusting tablet clocks for totals.
**Alternatives:** Client-clock durations or NTP enforcement on C2/C5 offline tablets.
**Why:** Offline tablets drift; tying durations to feed intervals prevents clock skew from shifting minutes between shifts.
**Revisit if:** Operators must manually create stops missing from the PLC feed.

### ADR-4 — Prorated shift minutes + start-shift event counts
**Decision:** Shift reports prorate `minutes` across `06:00`/`14:00`/`22:00` IST boundaries (`S-1003` 20/25, `S-1005` 30/30, `S-1007` 20/20) while counting open/boundary stop events deterministically.
**Alternatives:** Assigning 100% of a boundary stop to its start shift.
**Why:** Prevents a cross-shift breakdown from distorting shift Pareto shares while keeping feed stop IDs immutable.
**Revisit if:** Plant KPI reporting standardizes exclusively on start-shift attribution.

### ADR-5 — Versioned taxonomy as data + publish-time `taxonomy_code_map`
**Decision:** Taxonomy versions are immutable rows (`published` / `retired`); sync events validate against the version stamped when captured offline (`v3`) and receive `taxonomy_update` + `code_map` when `v4` is published.
**Alternatives:** Overwriting labels in place or rejecting older-version queued events.
**Why:** Tablets offline across a `14:00` v4 rollout can still flush valid v3 tags without losing history or breaking cross-version reporting.
**Revisit if:** Taxonomy restructures require many-to-many code splits.

### ADR-6 — Zero-build vanilla PWA (`public/`) with zero-PII `localStorage` queue
**Decision:** Serve a ~60 KB vanilla HTML/CSS/ES-module PWA with a shell-only Service Worker (`sw.js`) and `localStorage` queue (`dl_offline_queue_v1`), caching only non-PII operational reference data (`taxonomy`, `stops`, `shifts`, `role`, `tablet_id`).
**Alternatives:** React/Vite SPA, caching `/api/bootstrap` in Cache Storage, or IndexedDB wrapper libraries.
**Why:** Runs fast on 2018 2 GB RAM Android tablets with zero build step and guarantees zero PII (`users`, PINs, names) in `localStorage` or `CacheStorage`.
**Revisit if:** Offline queues grow to hundreds of rich payloads per device (switch `dl_offline_queue_v1` to IndexedDB).

## Where the AI was wrong and how I caught it

1. **PDF reason-code table column scrambling.** Layout-preserving PDF extraction shifted `Spindle/axis` under Tooling and `requires_part_number` under Changeover. Checking the raw PDF text stream corrected the seed: `Spindle/axis` belongs to Machine breakdown, and part-number validation belongs to Waiting for material.
2. **Fastify plugin encapsulation.** Registering `authPlugin` with `app.register(...)` hid `app.authenticate` and `app.requireRole` from sibling route plugins at boot. Fixed by applying `await authPlugin(app)` directly on the root Fastify instance.
3. **Wrong denominator in boundary-stop detection.** Initial `buildBoundaryStops` compared allocated shift minutes to the full stop rather than the active `stop_segments` interval, masking `S-1003` after split/boundary checks. Fixed to compare against each segment's own duration.
4. **Empty projections after seeding.** Initial seed populated `stops` without calling `refreshDerived(db)`, yielding 0 downtime minutes in reports until verified by `smoke.mjs`.
5. **Draft taxonomy, missing distinct-split guard, and missing SQLite triggers.** Code review caught four subtle gaps: `isKnownVersion` matched `draft` taxonomy rows instead of restricting to `('published', 'retired')`; `POST /api/stops/:stopId/split` lacked enforcement that the two segments carry distinct reason codes; `AMENDMENT_APPLIED` lacked explicit `old_value`/`new_value`/`changed_by`/`reason`/`timestamp` audit keys; and `shift_signoffs`/`audit_chain` lacked `BEFORE UPDATE`/`BEFORE DELETE` SQLite triggers.
6. **Stale `:8080` server masking write-path tests.** Running `actions-test.mjs` against a pre-existing server on `:8080` failed on already-signed shifts (`409`); moving automated verification to `scripts/e2e-test.mjs` with an isolated temp SQLite DB and ephemeral port guarantees deterministic runs.
