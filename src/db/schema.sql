-- Schema for the Unit-2 downtime log.
-- Reference data + a single append-only event log + rebuildable projections.
-- Everything is stored in UTC ISO-8601 ('YYYY-MM-DDTHH:MM:SSZ'); IST is a display concern.

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------- reference
CREATE TABLE IF NOT EXISTS plants (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cells (
  id            TEXT PRIMARY KEY,
  plant_id      TEXT NOT NULL REFERENCES plants(id),
  name          TEXT NOT NULL,
  sort_order    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS machines (
  id            TEXT PRIMARY KEY,
  cell_id       TEXT NOT NULL REFERENCES cells(id),
  label         TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_machines_cell ON machines(cell_id);

CREATE TABLE IF NOT EXISTS tablets (
  id            TEXT PRIMARY KEY,
  cell_id       TEXT NOT NULL REFERENCES cells(id),
  wifi_class    TEXT NOT NULL CHECK (wifi_class IN ('good', 'poor'))
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('operator', 'supervisor', 'manager')),
  pin_hash      TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS auth_attempts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tablet_id     TEXT,
  user_id       TEXT,
  at_utc        TEXT NOT NULL,
  ok            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_attempts ON auth_attempts(tablet_id, at_utc);

-- ------------------------------------------------------- versioned taxonomy
CREATE TABLE IF NOT EXISTS taxonomy_versions (
  version          INTEGER PRIMARY KEY,
  status           TEXT NOT NULL CHECK (status IN ('draft', 'published', 'retired')),
  effective_at_utc TEXT NOT NULL,
  checksum         TEXT NOT NULL,
  notes            TEXT,
  created_at_utc   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reason_codes (
  version              INTEGER NOT NULL REFERENCES taxonomy_versions(version),
  code                 TEXT NOT NULL,
  parent_code          TEXT,
  label                TEXT NOT NULL,
  group_label          TEXT,
  sort_order           INTEGER NOT NULL DEFAULT 0,
  requires_comment     INTEGER NOT NULL DEFAULT 0,
  requires_part_number INTEGER NOT NULL DEFAULT 0,
  supervisor_only      INTEGER NOT NULL DEFAULT 0,
  retired              INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (version, code)
);
CREATE INDEX IF NOT EXISTS idx_reason_codes_parent ON reason_codes(version, parent_code);

-- v3 -> v4 style mapping, produced when a new taxonomy version is published.
CREATE TABLE IF NOT EXISTS taxonomy_code_map (
  from_version INTEGER NOT NULL,
  from_code    TEXT NOT NULL,
  to_version   INTEGER NOT NULL,
  to_code      TEXT NOT NULL,
  PRIMARY KEY (from_version, from_code, to_version)
);

-- ---------------------------------------------------------------- feed data
CREATE TABLE IF NOT EXISTS stops (
  stop_id        TEXT PRIMARY KEY,
  machine_id     TEXT NOT NULL REFERENCES machines(id),
  start_utc      TEXT NOT NULL,
  end_utc        TEXT,                       -- NULL = stop still open
  source         TEXT NOT NULL DEFAULT 'feed',
  feed_seq       INTEGER,
  is_blip        INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'closed'
                 CHECK (status IN ('open', 'closed', 'merged')),
  merged_into    TEXT,
  ingested_at_utc TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  CHECK (end_utc IS NULL OR end_utc > start_utc)
);
CREATE INDEX IF NOT EXISTS idx_stops_machine_time ON stops(machine_id, start_utc);
CREATE INDEX IF NOT EXISTS idx_stops_status ON stops(status);

CREATE TABLE IF NOT EXISTS feed_rejects (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  stop_id          TEXT,
  raw_json         TEXT NOT NULL,
  reason           TEXT NOT NULL,
  received_at_utc  TEXT NOT NULL
);

-- ------------------------------------------------------- append-only events
CREATE TABLE IF NOT EXISTS events (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id             TEXT NOT NULL UNIQUE,
  type                 TEXT NOT NULL,
  aggregate_type       TEXT NOT NULL,
  aggregate_id         TEXT NOT NULL,
  actor_user_id        TEXT,
  actor_role           TEXT,
  tablet_id            TEXT,
  client_recorded_at   TEXT,
  clock_skew_ms        INTEGER,
  server_received_at_utc TEXT NOT NULL,
  taxonomy_version     INTEGER,
  payload_json         TEXT NOT NULL,
  supersedes_event_id  TEXT,
  prev_hash            TEXT,
  hash                 TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_aggregate ON events(aggregate_type, aggregate_id);
CREATE INDEX IF NOT EXISTS idx_events_received ON events(server_received_at_utc);

-- -------------------------------------------------------------- projections
CREATE TABLE IF NOT EXISTS stop_segments (
  segment_id        TEXT PRIMARY KEY,
  stop_id           TEXT NOT NULL REFERENCES stops(stop_id),
  start_utc         TEXT NOT NULL,
  end_utc           TEXT NOT NULL,
  reason_code       TEXT,
  taxonomy_version  INTEGER,
  source_event_id   TEXT,
  superseded_by     TEXT,
  CHECK (end_utc > start_utc)
);
CREATE INDEX IF NOT EXISTS idx_segments_stop ON stop_segments(stop_id);

CREATE TABLE IF NOT EXISTS stop_current (
  stop_id           TEXT PRIMARY KEY REFERENCES stops(stop_id),
  status            TEXT NOT NULL DEFAULT 'untagged'
                    CHECK (status IN ('untagged', 'tagged', 'tagged_incomplete', 'conflict', 'open')),
  reason_code       TEXT,
  taxonomy_version  INTEGER,
  last_event_id     TEXT,
  tagged_by         TEXT,
  tagged_at_utc     TEXT,
  tablet_id         TEXT,
  tag_count         INTEGER NOT NULL DEFAULT 0,
  updated_at_utc    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shifts (
  id              TEXT PRIMARY KEY,           -- '<business-date>#<A|B|C>'
  plant_id        TEXT NOT NULL REFERENCES plants(id),
  business_date   TEXT NOT NULL,
  shift_code      TEXT NOT NULL CHECK (shift_code IN ('A', 'B', 'C')),
  start_utc       TEXT NOT NULL,
  end_utc         TEXT NOT NULL,
  UNIQUE (business_date, shift_code)
);

CREATE TABLE IF NOT EXISTS shift_alloc (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  shift_id          TEXT NOT NULL REFERENCES shifts(id),
  stop_id           TEXT NOT NULL REFERENCES stops(stop_id),
  segment_id        TEXT NOT NULL,
  minutes           REAL NOT NULL,
  reason_code       TEXT,
  taxonomy_version  INTEGER,
  UNIQUE (shift_id, stop_id, segment_id)
);
CREATE INDEX IF NOT EXISTS idx_shift_alloc_shift ON shift_alloc(shift_id);

CREATE TABLE IF NOT EXISTS shift_signoffs (
  id               TEXT PRIMARY KEY,
  shift_id         TEXT NOT NULL REFERENCES shifts(id),
  signed_by        TEXT NOT NULL REFERENCES users(id),
  signed_at_utc    TEXT NOT NULL,
  taxonomy_version INTEGER NOT NULL,
  total_minutes    REAL NOT NULL,
  tagged_minutes   REAL NOT NULL,
  coverage_pct     REAL NOT NULL,
  open_stop_count  INTEGER NOT NULL,
  snapshot_hash    TEXT NOT NULL,
  prev_hash        TEXT
);

CREATE TABLE IF NOT EXISTS signoff_lines (
  signoff_id       TEXT NOT NULL REFERENCES shift_signoffs(id),
  code             TEXT NOT NULL,
  taxonomy_version INTEGER NOT NULL,
  minutes          REAL NOT NULL,
  stop_count       INTEGER NOT NULL,
  PRIMARY KEY (signoff_id, code)
);

CREATE TABLE IF NOT EXISTS amendments (
  id             TEXT PRIMARY KEY,
  signoff_id     TEXT NOT NULL REFERENCES shift_signoffs(id),
  target_type    TEXT NOT NULL,
  target_id      TEXT NOT NULL,
  before_json    TEXT NOT NULL,
  after_json     TEXT NOT NULL,
  actor_user_id  TEXT NOT NULL REFERENCES users(id),
  why            TEXT NOT NULL CHECK (length(why) >= 10),
  created_at_utc TEXT NOT NULL,
  prev_hash      TEXT,
  hash           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_chain (
  entity         TEXT NOT NULL,
  entity_id      TEXT NOT NULL,
  hash           TEXT NOT NULL,
  prev_hash      TEXT,
  created_at_utc TEXT NOT NULL,
  PRIMARY KEY (entity, entity_id)
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ------------------------------------------------------------ append-only
CREATE TRIGGER IF NOT EXISTS events_block_update
BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

CREATE TRIGGER IF NOT EXISTS events_block_delete
BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

CREATE TRIGGER IF NOT EXISTS signoff_lines_block_update
BEFORE UPDATE ON signoff_lines
BEGIN SELECT RAISE(ABORT, 'sign-off lines are frozen'); END;

CREATE TRIGGER IF NOT EXISTS signoff_lines_block_delete
BEFORE DELETE ON signoff_lines
BEGIN SELECT RAISE(ABORT, 'sign-off lines are frozen'); END;

CREATE TRIGGER IF NOT EXISTS amendments_block_update
BEFORE UPDATE ON amendments
BEGIN SELECT RAISE(ABORT, 'amendments are append-only'); END;

CREATE TRIGGER IF NOT EXISTS amendments_block_delete
BEFORE DELETE ON amendments
BEGIN SELECT RAISE(ABORT, 'amendments are append-only'); END;

CREATE TRIGGER IF NOT EXISTS shift_signoffs_block_update
BEFORE UPDATE ON shift_signoffs
BEGIN SELECT RAISE(ABORT, 'shift sign-offs are immutable'); END;

CREATE TRIGGER IF NOT EXISTS shift_signoffs_block_delete
BEFORE DELETE ON shift_signoffs
BEGIN SELECT RAISE(ABORT, 'shift sign-offs are immutable'); END;

CREATE TRIGGER IF NOT EXISTS audit_chain_block_update
BEFORE UPDATE ON audit_chain
BEGIN SELECT RAISE(ABORT, 'audit chain is append-only'); END;

CREATE TRIGGER IF NOT EXISTS audit_chain_block_delete
BEFORE DELETE ON audit_chain
BEGIN SELECT RAISE(ABORT, 'audit chain is append-only'); END;
