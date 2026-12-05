-- MoonShine console v2 schema (Postgres)
-- Applied automatically on boot when DATABASE_URL is set.

CREATE TABLE IF NOT EXISTS license_keys (
  key          TEXT PRIMARY KEY,
  hwid         TEXT,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  player       TEXT,
  version      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  bound_at     TIMESTAMPTZ,
  last_seen    TIMESTAMPTZ,
  online       BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_license_keys_hwid ON license_keys (hwid) WHERE hwid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_license_keys_status ON license_keys (status);

CREATE TABLE IF NOT EXISTS command_log (
  id           TEXT PRIMARY KEY,
  ts           TIMESTAMPTZ NOT NULL,
  "user"       TEXT NOT NULL,
  target       TEXT,
  mode         TEXT NOT NULL,
  text         TEXT NOT NULL,
  client       TEXT,
  status       TEXT NOT NULL,
  detail       TEXT,
  executed_by  TEXT
);

CREATE INDEX IF NOT EXISTS idx_command_log_ts ON command_log (ts DESC);
