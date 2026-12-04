-- 030: ops.v_ship_board (Davinder 2026-12-03) — every Best Buy order in SHIPPING and what it is waiting on, for the
-- Order Manager. state: held | label_exists | amazon_direct | amazon_to_warehouse (confirm arrival before label) |
-- ready_own_stock | needs_sourcing.
CREATE OR REPLACE VIEW ops.v_ship_board AS
WITH o AS (
  SELECT o.order_id, o.order_date, o.shipping_city, o.customer_province
  FROM public.orders o WHERE o.status = 'SHIPPING'
), lines AS (
  SELECT l.order_id,
         string_agg(coalesce(left(t.title, 60), l.sku) || ' (' || l.sku || ') x' || l.quantity, ' + ' ORDER BY l.sku) AS items,
         bool_and(c.sku IS NOT NULL) AS all_own_stock,
         count(*) AS n_lines
  FROM finance.v_order_lines l
  LEFT JOIN finance.v_sku_titles t USING (sku)
  LEFT JOIN finance.sku_landed_cost c USING (sku)
  WHERE l.order_id IN (SELECT order_id FROM o)
  GROUP BY l.order_id
), amz AS (
  SELECT k.bb_order_id AS order_id,
         string_agg(k.amazon_order_id || ' ' || coalesce(a.status, '?') ||
           CASE WHEN a.ships_to_warehouse THEN ' →warehouse' WHEN a.ships_to_warehouse IS FALSE THEN ' →customer' ELSE '' END, ', ') AS amazon,
         bool_or(a.ships_to_warehouse) AS to_warehouse,
         bool_or(a.ships_to_warehouse IS FALSE) AS to_customer
  FROM finance.order_links k LEFT JOIN finance.amazon_orders a USING (amazon_order_id)
  WHERE k.status = 'confirmed' AND k.bb_order_id IN (SELECT order_id FROM o)
  GROUP BY k.bb_order_id
), req AS (
  SELECT DISTINCT ON (s.order_id) s.order_id, s.status AS last_request, s.total AS last_total, s.error AS last_error
  FROM finance.ship_requests s WHERE s.action IN ('buy','quote') AND s.order_id IN (SELECT order_id FROM o)
  ORDER BY s.order_id, s.id DESC
), lbl AS (
  SELECT DISTINCT bb_order_id AS order_id FROM finance.shipping_labels WHERE bb_order_id IN (SELECT order_id FROM o)
  UNION
  SELECT order_id FROM finance.ship_requests WHERE action = 'buy' AND status IN ('label_bought','label_no_tracking','shipped') AND order_id IN (SELECT order_id FROM o)
), hold AS (
  SELECT order_id, string_agg(kind || ': ' || coalesce(reason, ''), '; ') AS hold
  FROM finance.order_holds WHERE released_at IS NULL AND order_id IN (SELECT order_id FROM o) GROUP BY order_id
)
SELECT o.order_id,
       (o.order_date AT TIME ZONE 'America/Toronto')::date AS order_day,
       (current_date - (o.order_date AT TIME ZONE 'America/Toronto')::date) AS age_days,
       coalesce(lines.items, '(lines not synced yet)') AS items,
       o.shipping_city || ' ' || coalesce(o.customer_province, '') AS ship_to,
       CASE
         WHEN hold.order_id IS NOT NULL THEN 'held'
         WHEN lbl.order_id IS NOT NULL THEN 'label_exists'
         WHEN amz.to_customer THEN 'amazon_direct'
         WHEN amz.to_warehouse THEN 'amazon_to_warehouse'
         WHEN lines.all_own_stock THEN 'ready_own_stock'
         ELSE 'needs_sourcing'
       END AS state,
       amz.amazon, hold.hold, req.last_request, req.last_total, req.last_error
FROM o
LEFT JOIN lines USING (order_id) LEFT JOIN amz USING (order_id) LEFT JOIN req USING (order_id)
LEFT JOIN lbl USING (order_id) LEFT JOIN hold USING (order_id)
ORDER BY o.order_date;
