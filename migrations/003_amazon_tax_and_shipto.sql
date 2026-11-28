-- Applied 2026-11-27. Additive only.
-- Amazon purchases: ship-to details (direct-to-customer vs LDAS warehouse) and tax split.
ALTER TABLE finance.amazon_orders
  ADD COLUMN IF NOT EXISTS ship_to_city        varchar,
  ADD COLUMN IF NOT EXISTS ship_to_province    varchar(2),
  ADD COLUMN IF NOT EXISTS ships_to_warehouse  boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS shipping_charged    numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_total           numeric(12,2),   -- total_charged - item_subtotal - shipping
  ADD COLUMN IF NOT EXISTS tax_recoverable     numeric(12,2),   -- GST/HST part (ITC claimed)
  ADD COLUMN IF NOT EXISTS tax_nonrecoverable  numeric(12,2),   -- PST/QST part -> product cost
  ADD COLUMN IF NOT EXISTS tax_expected        numeric(12,2),
  ADD COLUMN IF NOT EXISTS tax_check           varchar NOT NULL DEFAULT 'unchecked'; -- ok | mismatch | unknown_province | unchecked

ALTER TABLE finance.amazon_refunds
  ADD COLUMN IF NOT EXISTS refund_pretax       numeric(12,2),
  ADD COLUMN IF NOT EXISTS refund_nonrecoverable_tax numeric(12,2);

-- Every Gmail message we've processed (idempotency + parse-failure tracking)
CREATE TABLE IF NOT EXISTS finance.ingest_log (
  message_id  varchar PRIMARY KEY,
  source      varchar NOT NULL,          -- gmail_amazon | gmail_uline
  kind        varchar NOT NULL,          -- order | refund | return_request | shipped | payment_declined | other
  status      varchar NOT NULL,          -- ok | failed | skipped
  ref         varchar,                   -- amazon order id
  error       text,
  received_at timestamptz,
  processed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ingest_log_status_idx ON finance.ingest_log (status);

-- Sales-tax rates by delivery province. Recoverable = GST/HST (ITC). Edit here if rates change.
CREATE TABLE IF NOT EXISTS finance.tax_rates (
  province        varchar(2) PRIMARY KEY,
  recoverable_pct numeric(7,5) NOT NULL,   -- GST or full HST
  nonrecoverable_pct numeric(7,5) NOT NULL,-- PST / QST (not claimed)
  label           varchar NOT NULL
);
INSERT INTO finance.tax_rates VALUES
 ('ON',0.13,0,'HST 13%'),('NB',0.15,0,'HST 15%'),('NL',0.15,0,'HST 15%'),('PE',0.15,0,'HST 15%'),('NS',0.14,0,'HST 14%'),
 ('QC',0.05,0.09975,'GST 5% + QST 9.975%'),('BC',0.05,0.07,'GST 5% + PST 7%'),('SK',0.05,0.06,'GST 5% + PST 6%'),
 ('MB',0.05,0.07,'GST 5% + RST 7%'),('AB',0.05,0,'GST 5%'),('NT',0.05,0,'GST 5%'),('NU',0.05,0,'GST 5%'),('YT',0.05,0,'GST 5%')
ON CONFLICT (province) DO NOTHING;
