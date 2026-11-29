-- Daily brief archive (one row per brief day). The Gmail draft id is kept so re-runs don't create duplicate drafts.
CREATE TABLE IF NOT EXISTS finance.daily_briefs (
  brief_date  date PRIMARY KEY,         -- day the brief was made (Toronto)
  report_day  date NOT NULL,            -- settled day it reports (brief_date - 2)
  subject     text NOT NULL,
  body_html   text NOT NULL,
  data        jsonb,
  draft_id    varchar,
  created_at  timestamptz NOT NULL DEFAULT now()
);
