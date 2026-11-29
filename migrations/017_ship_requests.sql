-- Ship queue (Davinder 2026-11-29): buy the cheapest Stallion label for a Best Buy order and mark it shipped.
-- Insert a row (action 'quote' or 'buy'); the worker picks it up within a minute.
--   quote: rates only (POST /rates, nothing created, nothing paid)
--   buy:   POST /shipments -> GET /rates/{id} -> cheapest -> POST /labels/{id} -> Best Buy OR23 + OR24
-- A buy never spends more than max_total; above it the row stops at 'needs_approval'.
CREATE TABLE IF NOT EXISTS finance.ship_requests (
  id                   serial PRIMARY KEY,
  order_id             varchar NOT NULL,
  action               varchar NOT NULL CHECK (action IN ('quote', 'buy')),
  status               varchar NOT NULL DEFAULT 'pending',
    -- pending | quoted | needs_approval | label_bought | shipped | failed | skipped
  max_total            numeric(10,2) NOT NULL DEFAULT 15.00,
  requested_by         varchar NOT NULL DEFAULT 'davinder',
  stallion_shipment_id varchar,
  service              varchar,
  service_name         varchar,
  carrier              varchar,
  total                numeric(10,2),
  rates                jsonb,
  tracking_number      varchar,
  label_url            text,
  bb_tracking_sent     boolean NOT NULL DEFAULT false,
  bb_shipped           boolean NOT NULL DEFAULT false,
  error                text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ship_requests_pending ON finance.ship_requests (status) WHERE status IN ('pending', 'label_bought');
-- One label per order: at most one buy that got as far as a label.
CREATE UNIQUE INDEX IF NOT EXISTS ship_requests_one_label ON finance.ship_requests (order_id)
  WHERE action = 'buy' AND status IN ('label_bought', 'shipped');
