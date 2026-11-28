-- Applied 2026-11-27
ALTER TABLE finance.amazon_orders ADD COLUMN IF NOT EXISTS pretax_cost numeric(12,2), ADD COLUMN IF NOT EXISTS discount numeric(12,2) NOT NULL DEFAULT 0;
