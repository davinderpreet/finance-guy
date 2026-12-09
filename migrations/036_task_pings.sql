-- 036: Task pings (Davinder 2026-12-06). ops.add_task only inserted a row, so a task sat until someone happened to open
-- that agent (task #33 for finance_guy blocked a label). The worker's task_pings job (every minute) now sends a Telegram
-- message to the people behind the assignee when a task is created or reassigned, and once when it goes overdue.
-- Additive only: two new tables + settings. Nothing here changes ops.tasks or any finance/public/cs table.

-- Who gets pinged for each agent. No row (or empty user_ids) = every ops.telegram_users row with role 'owner'.
-- muted = no pings for that agent at all. A person must have messaged the bot once to appear in ops.telegram_users
-- (unknown users are recorded with their Telegram ID); then add their user_id here, e.g. Barbie for cs_agent / team.
CREATE TABLE IF NOT EXISTS ops.task_ping_routes (
  agent      text PRIMARY KEY REFERENCES ops.agents(agent),
  user_ids   bigint[] NOT NULL DEFAULT '{}',
  muted      boolean NOT NULL DEFAULT false,
  note       text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ops.task_ping_routes (agent, muted, note) VALUES
  ('system', true, 'internal agent, nobody to ping')
ON CONFLICT (agent) DO NOTHING;

-- One row per ping sent. kind 'assigned' (new or reassigned, key = assignee) or 'overdue' (key = assignee|due_at,
-- so moving the due date re-arms it). The row is written before sending and removed if Telegram fails, so a ping
-- is retried next minute and never sent twice.
CREATE TABLE IF NOT EXISTS ops.task_pings (
  task_id  bigint NOT NULL REFERENCES ops.tasks(id),
  kind     text NOT NULL CHECK (kind IN ('assigned','overdue')),
  key      text NOT NULL,
  assignee text NOT NULL,
  sent_to  bigint[] NOT NULL DEFAULT '{}',
  sent_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, kind, key)
);

INSERT INTO finance.app_settings (key, value, note) VALUES
  ('task_pings', 'true', 'Telegram ping when an ops task is created, reassigned or goes overdue. false = off.'),
  ('task_pings_since', to_jsonb(now()), 'Only tasks created/updated after this time are pinged (no backlog flood on rollout).')
ON CONFLICT (key) DO NOTHING;
