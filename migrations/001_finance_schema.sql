-- LDAS Best Buy per-order P&L — finance schema (additive; does not touch public.* tables)
-- Sign convention for finance.cost_events.amount: + money in, - money out (CAD, pre-tax unless noted)

CREATE SCHEMA IF NOT EXISTS finance;

-- Best Buy order references the existing sync doesn't store (shop reference = Amazon order #, tracking)
CREATE TABLE IF NOT EXISTS finance.bb_order_refs (
  order_id        varchar PRIMARY KEY,
  shop_reference  varchar,
  tracking_number varchar,
  carrier         varchar,
  synced_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bb_order_refs_shopref_idx ON finance.bb_order_refs (shop_reference);
CREATE INDEX IF NOT EXISTS bb_order_refs_tracking_idx ON finance.bb_order_refs (tracking_number);

-- Amazon.ca personal-account purchases parsed from Gmail
CREATE TABLE IF NOT EXISTS finance.amazon_orders (
  amazon_order_id varchar PRIMARY KEY,           -- 701-8883575-0687461
  order_date      timestamptz NOT NULL,
  ship_to_name    varchar,                        -- "LDAS – Brampton, Ontario" => business
  is_business     boolean NOT NULL DEFAULT false,
  item_subtotal   numeric(12,2),
  total_charged   numeric(12,2),                  -- incl. tax/shipping, as charged to card
  tax_estimate    numeric(12,2),
  status          varchar NOT NULL DEFAULT 'ordered', -- ordered|shipped|delivered|cancelled|returned
  source_msg_id   varchar,
  raw             jsonb,
  parsed_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS amazon_orders_date_idx ON finance.amazon_orders (order_date);

CREATE TABLE IF NOT EXISTS finance.amazon_order_items (
  id              bigserial PRIMARY KEY,
  amazon_order_id varchar NOT NULL REFERENCES finance.amazon_orders ON DELETE CASCADE,
  asin            varchar,
  title           text,
  quantity        integer NOT NULL DEFAULT 1,
  unit_price      numeric(12,2),
  bb_sku          varchar                          -- learned mapping, filled by matcher
);
CREATE INDEX IF NOT EXISTS amazon_items_order_idx ON finance.amazon_order_items (amazon_order_id);

CREATE TABLE IF NOT EXISTS finance.amazon_refunds (
  id              bigserial PRIMARY KEY,
  amazon_order_id varchar NOT NULL,
  refund_date     timestamptz NOT NULL,
  amount          numeric(12,2) NOT NULL,
  reason          text,
  source_msg_id   varchar UNIQUE
);
CREATE INDEX IF NOT EXISTS amazon_refunds_order_idx ON finance.amazon_refunds (amazon_order_id);

-- Best Buy order <-> Amazon order (many-to-many, with cost share)
CREATE TABLE IF NOT EXISTS finance.order_links (
  id              bigserial PRIMARY KEY,
  bb_order_id     varchar NOT NULL,
  amazon_order_id varchar NOT NULL,
  method          varchar NOT NULL CHECK (method IN ('shop_reference','auto','manual')),
  confidence      numeric(4,3) NOT NULL DEFAULT 1,
  status          varchar NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','suggested','rejected')),
  cost_share      numeric(6,4) NOT NULL DEFAULT 1,  -- share of the Amazon order's cost charged to this BB order
  created_at      timestamptz NOT NULL DEFAULT now(),
  reviewed_by     varchar,
  UNIQUE (bb_order_id, amazon_order_id)
);
CREATE INDEX IF NOT EXISTS order_links_amz_idx ON finance.order_links (amazon_order_id);

-- Packaging (ULINE)
CREATE TABLE IF NOT EXISTS finance.packaging_materials (
  uline_item_no     varchar PRIMARY KEY,           -- e.g. S-4125
  description       text,
  uom               varchar,
  unit_cost         numeric(12,4),                 -- latest per-unit cost (pre-tax)
  last_invoice_no   varchar,
  last_invoice_date date
);
CREATE TABLE IF NOT EXISTS finance.packaging_price_history (
  uline_item_no varchar NOT NULL,
  invoice_no    varchar NOT NULL,
  invoice_date  date NOT NULL,
  qty           numeric(12,2),
  unit_cost     numeric(12,4) NOT NULL,
  PRIMARY KEY (uline_item_no, invoice_no)
);
-- What packaging each SKU uses (decided per SKU)
CREATE TABLE IF NOT EXISTS finance.sku_packaging (
  sku            varchar NOT NULL,
  uline_item_no  varchar NOT NULL,
  qty_per_unit   numeric(8,3) NOT NULL DEFAULT 1,
  effective_from date NOT NULL DEFAULT '2026-01-01',
  PRIMARY KEY (sku, uline_item_no, effective_from)
);

-- Landed cost for SKUs shipped from LDAS's own stock (not bought on Amazon per order)
CREATE TABLE IF NOT EXISTS finance.sku_landed_cost (
  sku            varchar NOT NULL,
  unit_cost      numeric(12,2) NOT NULL,
  effective_from date NOT NULL DEFAULT '2026-01-01',
  note           text,
  PRIMARY KEY (sku, effective_from)
);

-- Stallion labels (outbound + return), from GET /billing/transactions
CREATE TABLE IF NOT EXISTS finance.shipping_labels (
  stallion_shipment_id varchar PRIMARY KEY,
  tracking_number      varchar,
  bb_order_id          varchar,
  is_return            boolean NOT NULL DEFAULT false,
  label_cost           numeric(12,2),
  adjustments          numeric(12,2) NOT NULL DEFAULT 0,
  total_cost           numeric(12,2),
  created_at           timestamptz,
  raw                  jsonb
);
CREATE INDEX IF NOT EXISTS labels_tracking_idx ON finance.shipping_labels (tracking_number);
CREATE INDEX IF NOT EXISTS labels_order_idx ON finance.shipping_labels (bb_order_id);

-- The ledger: every revenue/cost/credit per order. Re-runs are idempotent via the unique key.
CREATE TABLE IF NOT EXISTS finance.cost_events (
  id          bigserial PRIMARY KEY,
  order_id    varchar NOT NULL,                     -- Best Buy order id
  event_date  timestamptz NOT NULL,
  event_type  varchar NOT NULL CHECK (event_type IN (
    'revenue_item','revenue_shipping','commission',
    'amazon_cost','amazon_refund','own_stock_cost',
    'packaging','label','label_adjustment','return_label',
    'customer_refund','commission_refund','writeoff','restock_credit','other')),
  amount      numeric(12,2) NOT NULL,               -- + in / - out
  is_estimate boolean NOT NULL DEFAULT false,
  source      varchar NOT NULL,                     -- mirakl|gmail_amazon|uline|stallion|manual|calc
  source_ref  varchar NOT NULL,                     -- id in the source system
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, event_type, source, source_ref)
);
CREATE INDEX IF NOT EXISTS cost_events_order_idx ON finance.cost_events (order_id);
CREATE INDEX IF NOT EXISTS cost_events_date_idx ON finance.cost_events (event_date);

-- Best Buy payouts (cash in)
CREATE TABLE IF NOT EXISTS finance.payouts (
  payout_id    varchar PRIMARY KEY,
  period_start date,
  period_end   date,
  payout_date  date,
  amount       numeric(12,2) NOT NULL,
  raw          jsonb
);

-- Month-level costs not tied to one order (ad spend, Stallion top-ups for cash view, software...)
CREATE TABLE IF NOT EXISTS finance.monthly_costs (
  month    date NOT NULL,                           -- first of month
  category varchar NOT NULL,                        -- ads|software|other
  amount   numeric(12,2) NOT NULL,                  -- positive number = cost
  source   varchar NOT NULL DEFAULT 'manual',
  note     text,
  PRIMARY KEY (month, category, source)
);

-- Cash movements (for the cash-flow view)
CREATE TABLE IF NOT EXISTS finance.cash_movements (
  id          bigserial PRIMARY KEY,
  move_date   date NOT NULL,
  direction   varchar NOT NULL CHECK (direction IN ('in','out')),
  category    varchar NOT NULL,                     -- bb_payout|amazon_purchase|amazon_refund|stallion_topup|uline|ads|other
  amount      numeric(12,2) NOT NULL,
  source_ref  varchar,
  UNIQUE (category, source_ref)
);

CREATE TABLE IF NOT EXISTS finance.sync_state (
  source     varchar PRIMARY KEY,
  cursor     text,
  last_run   timestamptz,
  last_error text
);

-- Per-order P&L
CREATE OR REPLACE VIEW finance.v_order_pnl AS
SELECT
  o.order_id,
  o.order_date,
  o.status,
  CASE WHEN EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = o.order_id AND l.status='confirmed')
       THEN 'amazon_dropship' ELSE 'own_stock' END                                         AS route,
  COALESCE(SUM(e.amount) FILTER (WHERE e.event_type IN ('revenue_item','revenue_shipping')),0) AS revenue,
  COALESCE(SUM(e.amount) FILTER (WHERE e.event_type IN ('commission','commission_refund')),0)  AS commission,
  COALESCE(SUM(e.amount) FILTER (WHERE e.event_type IN ('amazon_cost','amazon_refund','own_stock_cost','restock_credit','writeoff')),0) AS product_cost,
  COALESCE(SUM(e.amount) FILTER (WHERE e.event_type = 'packaging'),0)                         AS packaging,
  COALESCE(SUM(e.amount) FILTER (WHERE e.event_type IN ('label','label_adjustment','return_label')),0) AS shipping,
  COALESCE(SUM(e.amount) FILTER (WHERE e.event_type = 'customer_refund'),0)                   AS refunds,
  COALESCE(SUM(e.amount),0)                                                                   AS profit,
  CASE WHEN COALESCE(SUM(e.amount) FILTER (WHERE e.event_type IN ('revenue_item','revenue_shipping')),0) = 0 THEN NULL
       ELSE ROUND(100 * COALESCE(SUM(e.amount),0) /
            SUM(e.amount) FILTER (WHERE e.event_type IN ('revenue_item','revenue_shipping')), 1) END AS margin_pct,
  BOOL_OR(e.is_estimate)                                                                      AS has_estimates,
  CASE
    WHEN NOT COALESCE(BOOL_OR(e.event_type IN ('amazon_cost','own_stock_cost')),false) THEN 'missing_product_cost'
    WHEN NOT COALESCE(BOOL_OR(e.event_type = 'label'),false) THEN 'missing_label'
    WHEN NOT COALESCE(BOOL_OR(e.event_type = 'packaging'),false) THEN 'missing_packaging'
    WHEN COALESCE(BOOL_OR(e.is_estimate),false) THEN 'estimated'
    ELSE 'complete' END                                                                       AS costing_status
FROM public.orders o
LEFT JOIN finance.cost_events e ON e.order_id = o.order_id
WHERE o.order_date >= '2026-01-01' AND o.status NOT IN ('CANCELED','REFUSED','WAITING_DEBIT_PAYMENT')
GROUP BY o.order_id, o.order_date, o.status;

-- Daily P&L (by order date)
CREATE OR REPLACE VIEW finance.v_daily_pnl AS
SELECT (order_date AT TIME ZONE 'America/Toronto')::date AS day,
       COUNT(*) AS orders,
       SUM(revenue) revenue, SUM(commission) commission, SUM(product_cost) product_cost,
       SUM(packaging) packaging, SUM(shipping) shipping, SUM(refunds) refunds,
       SUM(profit) profit,
       ROUND(100*SUM(profit)/NULLIF(SUM(revenue),0),1) margin_pct,
       COUNT(*) FILTER (WHERE costing_status <> 'complete') AS orders_incomplete
FROM finance.v_order_pnl
GROUP BY 1;

-- Monthly P&L incl. ad spend and other month-level costs
CREATE OR REPLACE VIEW finance.v_monthly_pnl AS
WITH m AS (
  SELECT date_trunc('month', day)::date AS month, SUM(orders) orders, SUM(revenue) revenue,
         SUM(profit) order_profit
  FROM finance.v_daily_pnl GROUP BY 1
), c AS (
  SELECT month, SUM(amount) FILTER (WHERE category='ads') ads, SUM(amount) FILTER (WHERE category<>'ads') other
  FROM finance.monthly_costs GROUP BY 1
)
SELECT m.month, m.orders, m.revenue, m.order_profit,
       COALESCE(c.ads,0) ad_spend, COALESCE(c.other,0) other_costs,
       m.order_profit - COALESCE(c.ads,0) - COALESCE(c.other,0) AS net_profit
FROM m LEFT JOIN c USING (month);
