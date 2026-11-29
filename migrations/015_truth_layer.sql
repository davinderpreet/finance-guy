-- Truth layer (Davinder 2026-11-28/29): "no assumptions, not a single penny".
-- Every order is exactly one of:
--   verified   : every cost comes from a source document (Amazon email, Stallion bill, BB ledger, landed cost)
--   unresolved : something is estimated, flagged, or money is still owed to us -> shown separately, never mixed in
--   excluded   : not a sale yet (unfulfilled: nothing shipped & not refunded; pending: < 2 days old)
-- Reporting window for the agent: 2026-07-01 onward (Jan-Jun still has orders missing Amazon costs).
CREATE OR REPLACE VIEW finance.v_order_truth AS
SELECT r.order_id, r.order_date, (r.order_date AT TIME ZONE 'America/Toronto')::date AS day, r.status, r.fulfilment_route,
  r.revenue, r.commission, r.product_cost, r.packaging, r.shipping, r.refunds, r.profit,
  CASE
    WHEN r.fulfilment_route IN ('unfulfilled','pending') THEN 'excluded'
    WHEN r.has_estimates OR r.fulfilment_route LIKE 'flag_%'
      OR EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = r.order_id AND l.status = 'confirmed' AND l.issue = 'amazon_reused')
      OR (r.fulfilment_route = 'refunded' AND r.product_cost < -0.01)
      OR (r.revenue <= 0 AND r.fulfilment_route <> 'refunded') THEN 'unresolved'
    ELSE 'verified' END AS truth,
  CASE
    WHEN r.fulfilment_route = 'unfulfilled' THEN 'not shipped, not refunded'
    WHEN r.fulfilment_route = 'pending' THEN 'under 2 days old'
    WHEN EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = r.order_id AND l.status = 'confirmed' AND l.issue = 'amazon_reused')
      THEN 'Amazon # used on several BB orders'
    WHEN r.fulfilment_route = 'refunded' AND r.product_cost < -0.01 THEN 'refunded, Amazon cost not recovered'
    WHEN r.revenue <= 0 AND r.fulfilment_route <> 'refunded' THEN 'revenue not synced from Best Buy'
    WHEN r.fulfilment_route = 'flag_amazon_email_missing' THEN 'Amazon # typed, email missing'
    WHEN r.fulfilment_route = 'flag_label_no_amazon_no_cost' THEN 'label, no Amazon #, no landed cost'
    WHEN r.fulfilment_route = 'flag_label_but_amazon_to_customer' THEN 'Stallion label but Amazon shipped to customer'
    WHEN r.fulfilment_route = 'flag_amazon_to_ldas_no_label' THEN 'Amazon to warehouse, no Stallion label'
    WHEN r.has_estimates THEN 'estimated cost (tax or SKU average)'
  END AS reason
FROM finance.v_order_route r;

CREATE OR REPLACE VIEW finance.v_daily_truth AS
SELECT day,
  count(*) FILTER (WHERE truth <> 'excluded') AS orders,
  round(sum(revenue) FILTER (WHERE truth <> 'excluded'), 2) AS revenue,
  count(*) FILTER (WHERE truth = 'verified') AS verified_orders,
  round(coalesce(sum(profit) FILTER (WHERE truth = 'verified'), 0), 2) AS verified_profit,
  count(*) FILTER (WHERE truth = 'unresolved') AS unresolved_orders,
  round(coalesce(sum(profit) FILTER (WHERE truth = 'unresolved'), 0), 2) AS unresolved_profit,
  count(*) FILTER (WHERE truth = 'excluded') AS excluded_orders,
  round(coalesce(sum(revenue) FILTER (WHERE truth = 'excluded'), 0), 2) AS excluded_revenue
FROM finance.v_order_truth WHERE day >= '2026-07-01' GROUP BY day;

-- Monthly: verified net = verified order profit - ads - other BB fees - fixed (BB share). Unresolved shown beside it.
CREATE OR REPLACE VIEW finance.v_monthly_truth AS
WITH d AS (
  SELECT date_trunc('month', day)::date AS month, sum(orders) orders, sum(revenue) revenue,
         sum(verified_orders) verified_orders, sum(verified_profit) verified_profit,
         sum(unresolved_orders) unresolved_orders, sum(unresolved_profit) unresolved_profit,
         sum(excluded_orders) excluded_orders
  FROM finance.v_daily_truth GROUP BY 1),
c AS (SELECT month, sum(amount) FILTER (WHERE category = 'ads') ads, sum(amount) FILTER (WHERE category <> 'ads') other
      FROM finance.monthly_costs GROUP BY 1),
f AS (SELECT month, sum(amount) fixed FROM finance.v_fixed_costs_monthly GROUP BY 1)
SELECT d.month, d.orders, d.revenue, d.verified_orders, d.verified_profit, d.unresolved_orders, d.unresolved_profit, d.excluded_orders,
  coalesce(c.ads, 0) ads, coalesce(c.other, 0) other_fees, coalesce(f.fixed, 0) fixed_costs,
  d.verified_profit - coalesce(c.ads, 0) - coalesce(c.other, 0) - coalesce(f.fixed, 0) AS net_verified,
  d.verified_profit + d.unresolved_profit - coalesce(c.ads, 0) - coalesce(c.other, 0) - coalesce(f.fixed, 0) AS net_if_unresolved_as_is
FROM d LEFT JOIN c USING (month) LEFT JOIN f USING (month);
