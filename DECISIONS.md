# DECISIONS

## What works / what partly works / what I did not do

**Works (backend vertical slice)**
- SQLite schema for the full model: reference data, versioned taxonomy, feed stops,
  append-only event log, segments, `stop_current`, prorated `shift_alloc`, sign-off
  and amendment tables with `UPDATE`/`DELETE` triggers.
- Auto-seed of Unit-2: 6 cells, 24 machines, 6 tablets, 5 PIN users, taxonomy v3
  (9 reasons / 32 sub-reasons with comment, part-number and supervisor-only rules),
  and stops S-1001…S-1009 including the open stop S-1006.
- PIN auth with scrypt hashes, signed HttpOnly session cookie, per-tablet lockout.
- Interval-based shift attribution: S-1003 splits 20/25, S-1005 30/30, S-1007 20/20.
- Idempotent feed ingest, hash-chained events with `/api/audit/verify`.
- 20-check smoke test that runs against HTTP or HTTPS.

**Partly works**
- `shift_alloc` is recomputed wholesale on every feed write. Correct and simple at
  8 stops/shift; it would need incremental recomputation at thousands of stops.
- Conflict state is modelled (`stop_current.status = 'conflict'`) but the tagging and
  sync endpoints that create it are not built yet.
- HTTPS is verified with a self-signed cert, but there is no trust-distribution or
  certificate rotation story for the tablets.

**Not done yet**
- `/api/sync` batch ingestion, tagging/split/merge endpoints, sign-off + amendments,
  review queue, PWA shell + service worker + IndexedDB outbox, dashboard.

## ADRs

### ADR-1 — SQLite + append-only event log, not an ORM with mutating rows
**Decision:** `stops` (feed truth) and `events` (human actions) are the only sources of
truth; `stop_current`, `stop_segments`, `shift_alloc` are rebuildable projections.
**Alternatives:** Prisma/Postgres with direct row updates; per-field audit trigger tables.
**Why:** sign-off immutability, conflict preservation, split/merge and amendments are all
"append an event" problems. A hash chain also gives tamper evidence for free.
**Revisit if:** multi-plant writes exceed one box, or reporting needs to go beyond a shift.

### ADR-2 — scrypt from `node:crypto` instead of Argon2id
**Decision:** PINs are hashed with scrypt (N=16384, r=8, p=1), stored server-side only.
**Alternatives:** Argon2id via `argon2` npm (native build), bcrypt.
**Why:** no native compilation on the plant box; the threat model is a shared tablet,
not an offline attacker with the hash file, and the PIN space is 10^4 regardless.
**Revisit if:** PINs are replaced by real credentials.

### ADR-3 — Durations never depend on device clocks
**Decision:** stop start/end come from the feed; the server stamps `server_received_at`.
Client time is stored but only used as `clock_skew_ms` evidence and for ordering display.
**Alternatives:** trust client timestamps, or NTP-sync the tablets.
**Why:** C2/C5 tablets drift and go offline; a skewed tablet must not be able to move
minutes between shifts. Tagging is interval-anchored, so clock skew cannot corrupt totals.
**Revisit if:** operators need to log downtime the feed missed (would need a new event type).

### ADR-4 — Prorate minutes across shifts, count stops once
**Decision:** reports expose prorated `minutes` *and* an `events` count attributed to the
shift containing the stop start.
**Alternatives:** whole stop to the starting shift; split the stop into two feed records.
**Why:** a 45-minute stop that starts at 13:40 must not inflate Shift A's drivers, and the
machine feed's stop ids must stay stable for audit. Reporting both answers both questions.
**Revisit if:** Suresh's team standardises on one attribution for KPI targets.

### ADR-5 — Taxonomy as data with a publish-time code map
**Decision:** versions are immutable rows; v4 arrives as new rows plus `taxonomy_code_map`;
events keep the version they were created under.
**Alternatives:** mutate labels in place; reject events from older versions.
**Why:** a tablet can be offline across the 14:00 rollout. Stamping the cached version
means zero rejected tags and zero rewrites, and reports stay comparable via the map.
**Revisit if:** sub-reason semantics change so much that mapping is lossy for a whole family.

## Where the AI was wrong and how I caught it

1. **The PDF's reason table is column-scrambled.** A layout-preserving text extraction
   put "Spindle/axis" under Tooling and "Part number" under Changeover. Reading the raw
   text stream in order showed the truth: Spindle/axis belongs to Machine breakdown, and
   the part-number requirement belongs to Waiting for material. Recorded in ASSUMPTIONS.md
   so an evaluator can see the reading, not just the result.
2. **Fastify decorators were registered in an encapsulated context.** `app.register(authPlugin)`
   made `app.authenticate` invisible to sibling route plugins, so the server crashed at
   boot with `app.requireRole is not a function`. Fixed by applying the plugin to the root
   instance (`await authPlugin(app)`).
3. **Boundary detection used the wrong denominator.** The first implementation compared a
   shift's allocated minutes to the *whole* stop and then filtered on total allocation,
   so S-1003 was never flagged as boundary-crossing. The correct test is per-segment:
   minutes in this shift < the segment's own duration.
4. **Seeding produced zero allocations.** The seed inserted stops but never rebuilt the
   projections, so the API answered with empty shift reports until `refreshDerived` ran.
   The "starts cleanly" check would have passed while the feature was silently empty —
   the smoke test is what caught it.
