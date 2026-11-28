-- Applied 2026-11-27
CREATE TABLE IF NOT EXISTS finance.app_secrets (key varchar PRIMARY KEY, value text NOT NULL, meta jsonb, updated_at timestamptz NOT NULL DEFAULT now());
