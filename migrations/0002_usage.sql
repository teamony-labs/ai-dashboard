-- How much the dashboard is used. See docs/team-ai-dashboard.md, decision 14.
-- `day` is the date in Japan time (YYYY-MM-DD). Rows older than 30 days are
-- deleted by the hourly cron.

-- One row per member who sent an accepted event on that day.
CREATE TABLE daily_senders (
  day   TEXT NOT NULL,
  email TEXT NOT NULL,
  PRIMARY KEY (day, email)
);

-- One row per day the page was opened by a person (not by the 30-second reload).
CREATE TABLE daily_views (
  day TEXT PRIMARY KEY
);
