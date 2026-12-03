-- 025: replacement labels (Davinder 2026-12-02): reship=true buys a new label for an order already shipped/received
-- (first label had a wrong address) and only updates tracking on Best Buy (OR23), never re-ships (OR24).
ALTER TABLE finance.ship_requests ADD COLUMN IF NOT EXISTS reship boolean NOT NULL DEFAULT false;
