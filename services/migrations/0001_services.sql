-- The schema as it was when tables were still made on the first request. IF NOT EXISTS, so it does
-- nothing on a database that already has them.

CREATE TABLE IF NOT EXISTS characters (
  character_id INTEGER PRIMARY KEY,
  name         TEXT NOT NULL,
  owner_hash   TEXT NOT NULL DEFAULT '',
  first_seen   TEXT NOT NULL,
  last_sign_in TEXT NOT NULL,
  banned_at    TEXT,
  ban_reason   TEXT
);

-- Only the key's hash is kept: a copy of this table signs nobody in.
CREATE TABLE IF NOT EXISTS api_keys (
  key_hash     TEXT PRIMARY KEY,
  character_id INTEGER NOT NULL,
  created_at   TEXT NOT NULL,
  last_used    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS api_keys_character ON api_keys (character_id, created_at);

CREATE TABLE IF NOT EXISTS images (
  id           TEXT PRIMARY KEY,
  character_id INTEGER NOT NULL,
  type         TEXT NOT NULL,
  size         INTEGER NOT NULL,
  width        INTEGER NOT NULL,
  height       INTEGER NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS images_owner ON images (character_id, created_at, id);
CREATE INDEX IF NOT EXISTS images_expiry ON images (expires_at);

CREATE TABLE IF NOT EXISTS upload_days (
  character_id INTEGER NOT NULL,
  day          TEXT NOT NULL,
  count        INTEGER NOT NULL,
  PRIMARY KEY (character_id, day)
);
