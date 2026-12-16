Read @Q2 Downtime Log Candidate Brief.pdf completely. Do NOT write any application code yet.

Following Section A ("Think First"), help me create DESIGN.md (1-2 pages) and ASSUMPTIONS.md first so I can commit them to Git before any code is written.

In DESIGN.md, address:
1. System architecture for a lightweight offline-capable PWA running on :8080 (HTTPS-ready) suited for 2018 Android tablets (2 GB RAM, intermittent Wi-Fi on TAB-C2 and TAB-C5, zero sensitive data stored locally).
2. Database schema & event-sourced data model covering cells (C1-C6), machines (M01-M24), users/PIN roles, versioned reason taxonomy (v3 now, safe for v4 rollout), stop intervals (including open stops end:null), stop split/merge, shift sign-off snapshots, and append-only post-sign-off audit amendments.
3. Explicit resolutions to all 4 Open Design Questions in Section C:
   - Gloves/speed (Anitha) vs. data accuracy/extra inputs (Suresh)
   - Offline conflict resolution when Ravi (TAB-C2) and Meena tag S-1003 differently
   - Technical definition of Shift Sign-Off Snapshot vs. auditable post-sign-off amendments
   - Shift-boundary attribution (06:00, 14:00, 22:00 IST) for stops like S-1003/S-1005/S-1007 and taxonomy v4 rollout while tablets are offline.

In ASSUMPTIONS.md, list our stack choice, runtime assumptions, edge-case handling (open stops, zero-duration blips, clock skew), and scope priorities for a rock-solid 90-minute vertical slice.

---

## 2026-12-16 14:0x — backend vertical slice

Now start building the backend on port 8080 using our schema in @DESIGN.md. Set up the SQLite database and auto-seed the sample data from @Q2 Downtime Log Candidate Brief.pdf — all 6 cells, 24 machines, the 5 users with their PINs, the v3 reason codes with their validation rules, and stops S-1001 through S-1009. Keep the code clean and modular, and let's verify it starts cleanly.

---

_Note: the brief's reason-code table extracts with misaligned columns from the PDF; the v3 reading used for the seed is documented in ASSUMPTIONS.md._

---

## 2026-12-16 14:1x — write endpoints

Inspect @src/routes/index.js and existing route files. Implement any missing API endpoints directly using the existing Fastify + SQLite setup. No explanations, code only:
1. POST /api/stops/:stopId/tag — 2-tap operator tagging; allow provisional tagging if required extra input (PN- + 5 digits or >=10 char comment) is omitted so glove operators aren't blocked, enforce supervisor-only on Planned maint / No prod, and flag conflicts if another operator already tagged the stop.
2. POST /api/stops/:stopId/split — supervisor splits a stop into two consecutive intervals with distinct reasons.
3. POST /api/stops/merge — supervisor merges adjacent blips (e.g., S-1008 + S-1009).
4. POST /api/sync — process queued offline tag events (handling taxonomy v3/v4 compatibility) and return conflict flags when concurrent tags collide.
5. POST /api/shifts/signoff — save an immutable shift snapshot for supervisor Anitha (PIN 4444).
6. POST /api/stops/:stopId/amend — post-sign-off supervisor edit requiring a reason, preserving the signed-off snapshot untouched and recording (old_value, new_value, changed_by, reason, timestamp) in the audit log.


