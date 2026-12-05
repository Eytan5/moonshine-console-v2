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

-- 1.57.0 friends relay: each player's own friend list (mutual = both rows exist) and friend-shared waypoints.
CREATE TABLE IF NOT EXISTS friend_links (
  player      TEXT NOT NULL,            -- lower-case Minecraft nickname
  friend      TEXT NOT NULL,            -- lower-case nickname on the player's friend list
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (player, friend)
);
CREATE INDEX IF NOT EXISTS idx_friend_links_friend ON friend_links (friend);

CREATE TABLE IF NOT EXISTS friend_waypoints (
  id          TEXT PRIMARY KEY,         -- client generated UUID
  owner       TEXT NOT NULL,            -- lower-case nickname of the player who placed it
  server      TEXT NOT NULL,            -- normalised server address (no default port)
  dim         TEXT NOT NULL,            -- e.g. minecraft:overworld
  name        TEXT NOT NULL,
  x           INTEGER NOT NULL,
  y           INTEGER NOT NULL,
  z           INTEGER NOT NULL,
  rgb         INTEGER NOT NULL DEFAULT 5636095,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_friend_waypoints_owner_server ON friend_waypoints (owner, server);
