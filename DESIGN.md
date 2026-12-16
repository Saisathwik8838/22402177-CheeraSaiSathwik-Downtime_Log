# DESIGN — CNC Shop-Floor Downtime Log (Unit-2)

## 1. Constraints that drive every choice
- 24 machines / 6 cells / 3 shifts IST: A 06:00–14:00, B 14:00–22:00, C 22:00–06:00.
- The machine feed already produces stop intervals. **We never invent a stop.** Operators only attach reasons to machine-emitted intervals.
- Tablets: 2018 Android, 2 GB RAM, old Chrome, shared, wiped without warning → installable PWA, <100 KB JS, **zero sensitive data local**.
- C2/C5 lose Wi-Fi for most of a shift → offline-first **writes**, not just cached reads.
- Suresh wants auditor-grade immutability + a live screen; Anitha wants 2-tap capture + the right to fix mistakes next morning.
- One local box, :8080, HTTPS-only. Docker optional.

## 2. Architecture

```
[2018 Android tablet]                    [one local box, :8080]
PWA shell (cached)                       Fastify (Node 20)
IndexedDB: outbox | stops |              ├─ /api/*        (RBAC, sync, reports)
  taxonomy snapshot | grants             ├─ static PWA    (manifest + SW)
        │                                ├─ SQLite (WAL)  event log + projections
        │  POST /api/sync (batch)        └─ HTTPS (self-signed cert in ./certs)
        └──────── HTTPS ───────────────►│
                                         ▲
[machine feed] ── POST /api/feed/stops ──┘  (idempotent, authoritative for start/end)
```

- **Server**: Node 20 + Fastify + better-sqlite3, one process serves the API and the static PWA. SQLite in WAL mode is the whole datastore: zero external services, transactional event log, trivial backup.
- **HTTPS**: if `certs/server.key` + `certs/server.crt` exist the listener is HTTPS. `npm run cert` generates a self-signed cert for the box's LAN IP; `localhost` is already a secure context, so the service worker and install prompt work during grading without trusting the cert.
- **Client**: vanilla ES2017 modules, no build step, no CDN (outbound is proxy-only). Service worker: cache-first app shell, stale-while-revalidate for GETs, POSTs never cached.
- **Offline write path**: every tap appends an event to the IndexedDB `outbox` and applies it to a local projection immediately. A sync loop (on `online`, every 30 s, and a manual button) POSTs the batch. Background Sync API is unreliable on these devices, so it is a bonus, never a dependency.
- **Idempotency**: client generates a UUIDv4 `event_id`; the server inserts with `ON CONFLICT DO NOTHING` and replies accepted / duplicate / rejected. Flaky Wi-Fi retries can never duplicate a tag.
- **Zero sensitive data on tablets**: cached = user id, name, role, stop intervals, reason codes. No PINs, no HR data. Offline identity is a server-signed, 12 h, revocable capability token issued after an online PIN login; PINs exist only as scrypt hashes server-side (`node:crypto`, no native build needed on the plant box). A reimage costs the unsynced outbox only — mitigated by an auto-sync banner and an "export outbox" button.
- **Clocks**: the server is the only time authority. Storage in UTC, display in Asia/Kolkata (+05:30, no DST).

## 3. Data model — immutable event log + rebuildable projections

Every human action is an event; every "current state" table is a projection that can be rebuilt from the log. That single decision buys conflict preservation, split/merge, sign-off immutability and amendments without four separate mechanisms.

**Reference**: `plants`, `cells` (C1–C6), `machines` (M01–M24 → cell), `tablets` (TAB-C1…C6, per-cell Wi-Fi class), `users` (id, name, role: operator|supervisor|manager, pin_hash), `shifts` (generated per business date; C spans midnight).

**Versioned taxonomy (append-only, never edited in place)**
- `taxonomy_versions(version PK, status, effective_at, checksum, notes)`
- `reason_codes(version, code, parent_code NULL, label, group_label, sort_order, requires_comment, requires_part_number, supervisor_only, retired)` — PK `(version, code)`.
- v3 seeded from the brief; v4 later inserted as **new rows** with `effective_at`. Every event stores `taxonomy_version`; labels are resolved at render time, so history never re-renders under a new taxonomy.

**Machine feed**
`stops(stop_id PK, machine_id, start_utc, end_utc NULL, source, feed_seq, is_blip, status open|closed|merged, merged_into NULL)` — `end_utc IS NULL` means open. Feed upsert is idempotent on `stop_id`; malformed rows land in `feed_rejects` instead of being coerced.

**Event log**
`events(event_id PK, seq, type, aggregate_type, aggregate_id, actor_user_id, actor_role, tablet_id, client_recorded_at, clock_skew_ms, server_received_at, taxonomy_version, payload_json, supersedes_event_id, hash, prev_hash)`

Types: `STOP_TAGGED`, `STOP_TAG_REVISED`, `STOP_SPLIT`, `STOP_MERGED`, `CONFLICT_RESOLVED`, `SHIFT_SIGNED_OFF`, `AMENDMENT_APPLIED`, `TAXONOMY_MAPPED`, `FEED_STOP_CLOSED`.

**Projections**
- `stop_segments(segment_id, stop_id, start_utc, end_utc, reason_code, taxonomy_version, source_event_id, superseded_by)` — an unsplit stop has exactly one segment equal to its interval. Splits add rows; originals are superseded, never deleted.
- `stop_current(stop_id, reason_code, taxonomy_version, status tagged|tagged_incomplete|conflict|untagged|open, tagged_by, tagged_at, tablet_id, tag_count)`
- `shift_alloc(shift_id, stop_id, segment_id, minutes REAL, reason_code, taxonomy_version)` — prorated attribution (see D4).
- `shift_signoffs(id, shift_id, signed_by, signed_at, taxonomy_version, total_minutes, tagged_minutes, coverage_pct, open_stop_count, snapshot_hash, prev_hash)` + `signoff_lines(signoff_id, code, version, minutes, stop_count)` (frozen).
- `amendments(id, signoff_id, target_type, target_id, before_json, after_json, actor, why, hash, prev_hash)`
- `audit_chain(entity, entity_id, hash, prev_hash, created_at)`
- SQLite triggers reject `UPDATE`/`DELETE` on `events`, `signoff_lines`, `amendments`, `audit_chain`.

**Split** — `STOP_SPLIT {stop_id, cuts:[t1,t2], segments:[…]}`; validated so cuts lie strictly inside the interval and segment durations sum to the original. **Merge** — `STOP_MERGED {stop_ids:[…], reason_code}`: S-1008 + S-1009 become one logical event (one row in reports), while both original stop rows and both tag histories survive. Reversal is just another event.

**Why not last-write-wins on a single `reason` column?** LWW destroys the fact that two operators disagreed — precisely the evidence Suresh needs.

## 4. Resolutions to Section C

### D1 — "Don't block gloved operators" vs "a wrong reason is worse than no reason"
**Invariant: fast capture, slow correction, and a coverage number you can trust.** Every minute is either explicitly attributed or explicitly counted as untagged — there is no silent default.

- Capture is never blocked: machine → stop → 9 large targets → sub-reason chips = 2 taps typical, 4 worst case. Conditional extras (comment ≥10 chars, `PN-\d{5}`) sit in a non-blocking "Add detail" step; an incomplete tag saves as `tagged_incomplete` and enters Anitha's review queue instead of being rejected.
- `Unknown` is a first-class outcome, so the tagging percentage is honest.
- Accuracy is enforced where it is cheap: a review queue sorted by minutes (20% of corrections fix 80% of minutes) and a sign-off that warns when coverage < 90% or unresolved conflicts exist.
- Supervisor-only codes (Planned maint / No prod) are hidden from operators — a role rule, not an accuracy tax on the floor.
- Suresh's real requirement is *no silent wrong numbers*; both stakeholders get their half without compromise.

### D2 — Ravi (TAB-C2, offline) tags S-1003 "Material", Meena tags it "Breakdown"
- Both events are stored. Same `aggregate_id`, different `actor`; nothing is overwritten.
- Projection rule: earliest `server_received_at` becomes `primary`; the stop's status becomes `conflict`. Conflict minutes count in total downtime but are **excluded from the Pareto of drivers**, so a disputed reason can never inflate a maintenance budget.
- Both tablets show "2 reasons for this stop — supervisor needed". Anitha resolves with `CONFLICT_RESOLVED {winner_event_id, why}`, or splits the stop — usually the truth (15 min breakdown + 25 min waiting).
- The losing tag remains visible forever: who, when, which tablet, and the measured clock skew.
- Resolution derives only from server arrival order plus an explicit supervisor event — never from device clocks — so replay is deterministic.
- On sync, if someone else tagged the same stop since the client's `base_version`, the response marks it `stale` and the UI says so without blocking.

### D3 — What "sign-off" means, and how correction stays legal
- A sign-off is **a computed, signed, immutable snapshot**, not a status flag: it freezes totals, counts, coverage, open-stop count, contributing segment ids, taxonomy version — hashed and chained to the previous entry.
- After sign-off, writes to that shift are still accepted, but only as `AMENDMENT_APPLIED` carrying `before`, `after`, actor, and a mandatory `why`. The snapshot row is never touched.
- The read model exposes three views: **frozen** (as signed), **current** (frozen ± amendments), **delta**. The dashboard and reports show frozen vs current; amended rows carry a badge linking to the trail.
- Auditor path: `GET /api/shifts/:id/snapshot` (byte-stable forever) → `GET …/amendments` (ordered chain) → `GET /api/audit/verify` (recomputes hashes, reports the first break). Even a DBA editing SQLite breaks the chain and is caught.
- Only supervisor/manager may amend; nobody is ever blocked from fixing a mistake, per Anitha.

### D4 — Shift-boundary attribution, and taxonomy v4 arriving while tablets are offline
- **Attribution is segment-level and prorated by real minutes inside each shift window.** A stop stays one physical record; `shift_alloc` slices it. S-1003 (13:40–14:25) = 20 min A + 25 min B; S-1005 (21:30–22:30) = 30 B + 30 C; S-1007 (05:40–06:20 on 11-11) = 20 min C of 10-11 + 20 min A of 11-11.
- Reports publish both **minutes** (prorated, for drivers) and **events** (stop counted once, in the shift containing its `start`, for root-cause counts). Both are frozen in the snapshot, so later taxonomy work cannot rewrite a past shift.
- Open stop at shift end (S-1006): excluded from closed-stop duration, recorded as `open_stop_count`; when the feed closes it, the minutes arrive as an **amendment**, not a rewrite.
- **Taxonomy v4 at 14:00 with C2 offline**: taxonomy is *data*, never code.
  - The tablet caches v3 plus its version id; offline tags are stamped `taxonomy_version = 3` from the cached snapshot.
  - The server accepts any version it has published (v1–v3), rejects unknown versions.
  - v4 is published with `effective_at = 14:00`. The next sync returns v4 **plus a publish-time `code_map` (v3→v4)**. The client stores v4 beside v3 and switches the picker only after the map is applied; already-queued v3 events are sent as v3 and stay v3.
  - Retired v3 codes are never deleted or remapped in place. Reports bucket them through `code_map` into their v4 successor and render "Tool offset adj (v3, retired)". Result: mid-shift rollout with zero rewrites, zero rejected tags, comparable reports.
  - An event's taxonomy version is **the one cached on the tablet when it was created**, not the server's current version. The first sync after 14:00 shows a non-blocking "v4 available" notice.

## 5. Non-goals for this slice
SSO/real auth hardening, multi-plant admin UI, PDF/Excel export, push notifications, i18n, editing feed-emitted timing, and any client-side PIN storage.
