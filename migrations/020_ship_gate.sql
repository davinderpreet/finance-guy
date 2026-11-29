-- Ship gate (Davinder 2026-11-29): label only for own stock or a placed Amazon order shipping to the warehouse.
-- override = true lets Davinder force one order. Auto-accept toggle lives in app_settings ('auto_accept').
ALTER TABLE finance.ship_requests ADD COLUMN IF NOT EXISTS override boolean NOT NULL DEFAULT false;
INSERT INTO finance.app_settings (key, value, note) VALUES ('auto_accept', 'true', 'Davinder 2026-11-29: accept every new Best Buy order')
ON CONFLICT (key) DO NOTHING;
