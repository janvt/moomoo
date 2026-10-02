-- MooMoo initial schema.
-- Timestamps are unix epoch milliseconds (INTEGER) unless noted.

CREATE TABLE users (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  role        TEXT NOT NULL CHECK (role IN ('friend', 'admin')),
  created_at  INTEGER NOT NULL
);

-- One-time invite links that enrol a passkey. Only the SHA-256 of the token is stored.
CREATE TABLE invites (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER,
  created_at  INTEGER NOT NULL
);

CREATE TABLE credentials (
  id          TEXT PRIMARY KEY,            -- base64url credential id
  user_id     TEXT NOT NULL REFERENCES users(id),
  public_key  BLOB NOT NULL,
  counter     INTEGER NOT NULL DEFAULT 0,
  transports  TEXT,                        -- JSON array
  created_at  INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX credentials_user ON credentials(user_id);

-- Pending WebAuthn ceremonies.
CREATE TABLE challenges (
  id          TEXT PRIMARY KEY,
  challenge   TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('register', 'login')),
  invite_hash TEXT,
  expires_at  INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE rings (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  pattern      TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pending', 'rung', 'denied', 'failed', 'lost')),
  message      TEXT,
  requested_at INTEGER NOT NULL,
  resolved_at  INTEGER
);
CREATE INDEX rings_requested ON rings(requested_at);
CREATE INDEX rings_user_requested ON rings(user_id, requested_at);

CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL
);

-- Last state pushed by Home Assistant (single row).
CREATE TABLE device_state (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  sleep             INTEGER,
  online            INTEGER,
  last_ring_at      TEXT,
  last_ring_pattern TEXT,
  updated_at        INTEGER
);
INSERT INTO device_state (id) VALUES (1);

-- Signatures of accepted HA pushes, for replay protection.
CREATE TABLE ingest_nonces (
  signature   TEXT PRIMARY KEY,
  expires_at  INTEGER NOT NULL
);

CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    TEXT,
  action      TEXT NOT NULL,
  detail      TEXT,                        -- JSON
  created_at  INTEGER NOT NULL
);
CREATE INDEX audit_created ON audit_log(created_at);

INSERT INTO settings (key, value) VALUES
  ('cooldown_seconds', '30'),
  ('hourly_limit', '12'),
  ('ring_timeout_seconds', '45');

