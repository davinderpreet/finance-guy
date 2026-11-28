-- Fixed monthly costs (Davinder 2026-11-28). Pre-tax CAD (LDAS claims ITCs). USD converted at the card's actual
-- rate 1.4628 (Lovable receipt 2026-11-20, incl. 4% FX fee). Accounting/insurance/bank fees: to come from the
-- accounting agent later. bb_share = portion charged to the Best Buy P&L (1 = all).
CREATE TABLE IF NOT EXISTS finance.fixed_costs (
  id              serial PRIMARY KEY,
  item            varchar NOT NULL,
  category        varchar NOT NULL,          -- warehouse | staff | software | accounting | insurance | bank
  amount_cad      numeric(12,2) NOT NULL,    -- per month, pre-tax CAD
  original_amount numeric(12,2),
  currency        varchar(3) DEFAULT 'CAD',
  billing         varchar DEFAULT 'monthly', -- monthly | yearly (amount_cad already /12)
  bb_share        numeric(5,4) NOT NULL DEFAULT 1,
  effective_from  date NOT NULL,
  effective_to    date,
  source          varchar NOT NULL DEFAULT 'davinder',
  note            text,
  UNIQUE (item, effective_from)
);

INSERT INTO finance.fixed_costs (item, category, amount_cad, original_amount, currency, billing, effective_from, source, note) VALUES
 ('Warehouse rent + utilities', 'warehouse', 650.00, 650.00, 'CAD', 'monthly', '2026-11-01', 'davinder', 'all in'),
 ('Staff: Honey, Chacha, Khushe, Barbie', 'staff', 675.00, 43000, 'INR', 'monthly', '2026-11-01', 'davinder', 'INR 25K+5K+5K+8K = $675 CAD'),
 ('Claude', 'software', 146.28, 100.00, 'USD', 'monthly', '2026-11-01', 'davinder', '$100 USD x 1.4628'),
 ('Lovable Pro 2', 'software', 73.14, 50.00, 'USD', 'monthly', '2026-11-01', 'gmail', 'receipt 2978-6432-8268, ex-HST'),
 ('Seller Labs Profit Genius', 'software', 58.50, 39.99, 'USD', 'monthly', '2026-11-01', 'gmail', 'receipt 2845-9057'),
 ('Canva', 'software', 10.83, 130.00, 'CAD', 'yearly', '2026-11-01', 'davinder', '$130/yr / 12'),
 ('Railway Hobby', 'software', 7.31, 5.00, 'USD', 'monthly', '2026-11-01', 'gmail', 'receipt 2160-4126'),
 ('ElevenLabs Starter', 'software', 7.31, 5.00, 'USD', 'monthly', '2026-11-01', 'gmail', 'receipt 2844-0411-1223, ex-HST')
ON CONFLICT (item, effective_from) DO UPDATE SET amount_cad = EXCLUDED.amount_cad, note = EXCLUDED.note;

-- One row per month per fixed cost, Best Buy share applied.
CREATE OR REPLACE VIEW finance.v_fixed_costs_monthly AS
SELECT m.month::date AS month, f.item, f.category, round(f.amount_cad * f.bb_share, 2) AS amount
FROM finance.fixed_costs f
CROSS JOIN LATERAL generate_series(date_trunc('month', f.effective_from), date_trunc('month', coalesce(f.effective_to, now()::date)), interval '1 month') m(month);

CREATE OR REPLACE VIEW finance.v_monthly_pnl AS
WITH m AS (
  SELECT date_trunc('month', day::timestamptz)::date AS month, sum(orders) orders, sum(revenue) revenue, sum(profit) order_profit
  FROM finance.v_daily_pnl GROUP BY 1),
c AS (
  SELECT month, sum(amount) FILTER (WHERE category = 'ads') ads, sum(amount) FILTER (WHERE category <> 'ads') other
  FROM finance.monthly_costs GROUP BY 1),
f AS (SELECT month, sum(amount) fixed FROM finance.v_fixed_costs_monthly GROUP BY 1)
SELECT m.month, m.orders, m.revenue, m.order_profit,
  coalesce(c.ads, 0) AS ad_spend, coalesce(c.other, 0) AS other_costs,
  m.order_profit - coalesce(c.ads, 0) - coalesce(c.other, 0) - coalesce(f.fixed, 0) AS net_profit,
  coalesce(f.fixed, 0) AS fixed_costs  -- appended last so CREATE OR REPLACE keeps existing column order
FROM m LEFT JOIN c USING (month) LEFT JOIN f USING (month);
