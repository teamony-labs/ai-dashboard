-- One row per Claude Code session. See docs/team-ai-dashboard.md, decision 9.
CREATE TABLE sessions (
  session_id   TEXT PRIMARY KEY,
  -- 'working' | 'waiting' | 'ended', decided by the newest event by client time.
  state        TEXT NOT NULL,
  -- Client time (ms) and tie-break rank of the event that set `state`.
  -- A row created by a `compact` event starts at -1 / 0 so any later event moves it.
  last_at      INTEGER NOT NULL,
  last_rank    INTEGER NOT NULL,
  -- Server time (ms) the Worker last moved this row. Freshness uses this.
  seen_at      INTEGER NOT NULL,
  -- Newest client time among the events applied to this row; the field columns
  -- below take the value of an event at least this new.
  fields_at    INTEGER NOT NULL,
  repo         TEXT NOT NULL,
  person_email TEXT,
  person_name  TEXT,
  branch       TEXT,
  app_version  TEXT,
  tool         TEXT,
  tool_version TEXT,
  model        TEXT,
  -- The first real request, or the first slash command until a real one arrives.
  task         TEXT,
  task_kind    TEXT,
  task_at      INTEGER
);

CREATE INDEX sessions_seen_at ON sessions (seen_at);
