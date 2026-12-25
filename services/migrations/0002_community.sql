-- Comments and shared documents, the reports about them, and what the admin tool shows.

-- last_seen is when the app last said it was running; note is the admin's own, never sent to the app.
ALTER TABLE characters ADD COLUMN last_seen    TEXT;
ALTER TABLE characters ADD COLUMN app_version  TEXT;
ALTER TABLE characters ADD COLUMN banned_until TEXT;
ALTER TABLE characters ADD COLUMN note         TEXT;
ALTER TABLE characters ADD COLUMN note_at      TEXT;

-- Everything a character posts, of every type, so removing, reporting and banning are written once.
-- type: comment, article, fit, layout. removed_by: author, admin, ban.
CREATE TABLE content (
  id             TEXT PRIMARY KEY,
  type           TEXT NOT NULL,
  character_id   INTEGER NOT NULL,
  title          TEXT NOT NULL DEFAULT '',
  body           TEXT NOT NULL,
  tags           TEXT NOT NULL DEFAULT '[]',
  subjects       TEXT NOT NULL DEFAULT '[]',
  visibility     TEXT NOT NULL DEFAULT 'public',
  version        INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  removed_at     TEXT,
  removed_by     TEXT,
  removed_reason TEXT
);
CREATE INDEX content_type ON content (type, created_at, id);
CREATE INDEX content_author ON content (character_id, created_at, id);

-- What each piece is about: an item type, a system, a region and so on. live is 0 once removed, so
-- counts need no join.
CREATE TABLE content_subjects (
  kind       TEXT NOT NULL,
  subject_id INTEGER NOT NULL,
  content_id TEXT NOT NULL,
  type       TEXT NOT NULL,
  live       INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (kind, subject_id, content_id)
) WITHOUT ROWID;
CREATE INDEX content_subjects_content ON content_subjects (content_id);

-- The text an edit replaced. A report is about what was there when it was made.
CREATE TABLE content_versions (
  content_id  TEXT NOT NULL,
  version     INTEGER NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  replaced_at TEXT NOT NULL,
  PRIMARY KEY (content_id, version)
) WITHOUT ROWID;

-- state: open, dismissed, upheld.
CREATE TABLE reports (
  content_id      TEXT NOT NULL,
  reporter_id     INTEGER NOT NULL,
  content_version INTEGER NOT NULL,
  reason          TEXT NOT NULL,
  note            TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'open',
  decided_at      TEXT,
  PRIMARY KEY (content_id, reporter_id)
) WITHOUT ROWID;
CREATE INDEX reports_state ON reports (state, created_at);

-- What a character has done today, against the daily limits. what: comment, document, edit, report.
CREATE TABLE post_days (
  character_id INTEGER NOT NULL,
  day          TEXT NOT NULL,
  what         TEXT NOT NULL,
  count        INTEGER NOT NULL,
  PRIMARY KEY (character_id, day, what)
) WITHOUT ROWID;

-- Every admin action, so a decision can be looked up later.
CREATE TABLE admin_log (
  id           INTEGER PRIMARY KEY,
  at           TEXT NOT NULL,
  action       TEXT NOT NULL,
  character_id INTEGER,
  content_id   TEXT,
  detail       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX admin_log_character ON admin_log (character_id, id);
