-- 023: let ship_queue buy Stallion labels for non-Best-Buy orders (Shopify), Davinder 2026-12-01.
-- source='shopify' rows carry the address + lines themselves; no Best Buy checks or OR23/OR24 calls.
-- service_pref: buy exactly this Stallion service (e.g. when the customer paid for Express); null = cheapest.
ALTER TABLE finance.ship_requests
  ADD COLUMN IF NOT EXISTS source       varchar NOT NULL DEFAULT 'bestbuy',
  ADD COLUMN IF NOT EXISTS ship_to      jsonb,
  ADD COLUMN IF NOT EXISTS ship_lines   jsonb,
  ADD COLUMN IF NOT EXISTS service_pref varchar;
