-- 028: Ops Lead on Telegram (Davinder 2026-12-03). Step 1 = read-only: answers questions from the journal / Neon
-- and sends a morning standup. Only Telegram users with allowed=true get answers; anyone else is recorded here
-- (so Davinder can confirm his ID) and told they are not authorised.
CREATE TABLE IF NOT EXISTS ops.telegram_users (
  user_id    bigint PRIMARY KEY,
  chat_id    bigint NOT NULL,
  name       text,
  username   text,
  role       text NOT NULL DEFAULT 'none' CHECK (role IN ('none','owner','team')),
  allowed    boolean NOT NULL DEFAULT false,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ops.telegram_messages (
  id       bigserial PRIMARY KEY,
  chat_id  bigint NOT NULL,
  user_id  bigint,
  role     text NOT NULL CHECK (role IN ('user','assistant','brief')),
  text     text NOT NULL,
  at       timestamptz NOT NULL DEFAULT now(),
  meta     jsonb
);
CREATE INDEX IF NOT EXISTS telegram_messages_chat_at ON ops.telegram_messages (chat_id, at DESC);

INSERT INTO finance.app_settings (key, value, note) VALUES
  ('ops_lead_brief_time', '"08:00"', 'Ops Lead morning standup time (America/Toronto, HH:MM). false = off.'),
  ('ops_lead_brief_last', 'null', 'Date the last Ops Lead standup was sent (set by the worker).')
ON CONFLICT (key) DO NOTHING;
