# Unit-2 Downtime Log

Offline-capable CNC shop-floor downtime log for 24 machines across 6 cells (`C1`–`C6`) and 3 IST shifts (`A` 06:00–14:00, `B` 14:00–22:00, `C` 22:00–06:00). Serves the Fastify + SQLite API and static zero-build PWA on port `8080`.

## Setup & Run (:8080)

Requires Node.js 20+ (tested on Node 24) and `openssl` (only if generating self-signed HTTPS certs).

```bash
npm install
npm run cert     # optional: creates certs/server.key + certs/server.crt for LAN HTTPS
npm start        # serves HTTPS on :8080 if certs exist, else HTTP on :8080
```

For local HTTP development even when `certs/` exists:

```bash
ALLOW_HTTP=1 npm start
```

On first boot, SQLite (`data/downtime.db`, WAL mode) auto-seeds:
- 6 cells (`C1`–`C6`), 24 machines (`M01`–`M24`), 6 tablets (`TAB-C1`–`TAB-C6`)
- 5 PIN users: `1111` Ravi (`operator`), `2222` Meena (`operator`), `3333` Karthik (`operator`), `4444` Anitha (`supervisor`), `5555` Suresh (`manager`)
- Taxonomy v3 (9 reasons / 32 sub-reasons, inherited `requires_comment`, `requires_part_number`, `supervisor_only`)
- Feed stops `S-1001`–`S-1009` (including open `S-1006`, boundary stops `S-1003`/`S-1005`/`S-1007`, and blip `S-1008` + `S-1009`)

## Automated Tests

```bash
npm test             # fast self-contained e2e suite against an isolated temp DB
npm run db:reset     # reset & re-seed data/downtime.db (stop server first)
npm run smoke        # 20 read checks against running server on :8080
npm run test:actions # 14 write checks against freshly seeded server on :8080
```

## Simulating Offline Tagging, Reconnect, and Sync Verification

1. Start the server (`ALLOW_HTTP=1 npm start` or `npm start`) and open `http://localhost:8080` (or `https://<lan-ip>:8080`) in Chrome.
2. Select cell **C2** (`TAB-C2`), enter operator PIN **1111** (Ravi), and tap **Unlock Terminal**.
3. Open **Chrome DevTools → Network** and set throttling to **Offline**.
   - The top banner switches immediately to `OFFLINE — Queuing locally`.
4. Tap **S-1003** (`M05`), choose **Waiting for material** → **Raw material unavailable** (leave `PN-12345` blank to test glove-speed provisional tagging, or enter `PN-12345`).
   - The tag is queued in `localStorage` under `dl_offline_queue_v1` (zero PII stored locally), the pending queue counter increments (`Sync Now (1)`), and `S-1003` updates locally.
5. Switch **Chrome DevTools → Network** back to **No throttling**.
   - Reconnecting triggers automatic sync (or tap **Sync Now**).
6. Verify sync and conflict handling:
   - Log in as **Meena** (`2222` on `TAB-C2`) and tag `S-1003` with **Machine breakdown → Mechanical fault** (either online or via offline queue + **Sync Now**) — both tags are preserved and `S-1003` is flagged `conflict`.
   - Log in as **Anitha** (`4444`) to resolve/split `S-1003`, merge `S-1008` + `S-1009`, sign off `2026-11-10#A`, and submit a post-sign-off amendment.
   - Log in as **Suresh** (`5555`) to inspect live top drivers, `% tagged`, frozen sign-off snapshots, and the verified audit hash chain (`/api/audit/verify`).

## API Surface

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Liveness and row counts |
| `POST` | `/api/auth/login` | `{ pin, tablet_id }` → HttpOnly signed session |
| `POST` | `/api/auth/logout` | Clear session cookie |
| `GET` | `/api/auth/me` | Current session role & tablet |
| `GET` | `/api/bootstrap?tablet_id=TAB-C2` | Taxonomy, cell-scoped stops, shifts, server clock |
| `GET` | `/api/stops`, `/api/stops/:stopId` | Stop list and stop detail (tags, segments) |
| `POST` | `/api/stops/:stopId/tag` | 2-tap tag; provisional on missing extras; conflict flag |
| `POST` | `/api/stops/:stopId/split` | Supervisor split into 2 distinct consecutive intervals |
| `POST` | `/api/stops/merge` | Supervisor merge of adjacent stops on one machine |
| `POST` | `/api/sync` | Idempotent offline batch sync (v3/v4 compatible, conflicts) |
| `POST` | `/api/shifts/signoff` | Immutable hashed shift snapshot (supervisor+) |
| `GET` | `/api/shifts/:shiftId/signoff` | Frozen snapshot + amendment delta |
| `POST` | `/api/stops/:stopId/amend` | Post-sign-off correction preserving frozen snapshot |
| `GET` | `/api/reports/shift/:shiftId` | Prorated downtime totals, coverage %, drivers, boundary stops |
| `GET` | `/api/audit/verify`, `/api/audit/events` | Hash-chain verification and append-only audit log |
