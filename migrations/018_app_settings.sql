-- Small key/value settings Davinder can change from chat (e.g. ship_return_address for Stallion labels).
CREATE TABLE IF NOT EXISTS finance.app_settings (
  key        varchar PRIMARY KEY,
  value      jsonb NOT NULL,
  note       text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
