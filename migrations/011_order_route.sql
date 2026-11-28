-- Fulfilment route per Best Buy order (Davinder's rule, Nov 28 2026). BB order is the anchor:
--   Stallion label only                      -> own_stock
--   Amazon order to LDAS + Stallion label    -> amazon_to_warehouse
--   Amazon order to customer, no label       -> amazon_direct
--   fully refunded / cancelled               -> refunded
--   no label, no Amazon, not refunded, >2d   -> unfulfilled (excluded from profit, listed daily)
--   anything else                            -> flag_* (shown in the daily brief, kept aside)
CREATE OR REPLACE VIEW finance.v_order_route AS
WITH f AS (
  SELECT p.*,
    EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.bb_order_id = p.order_id AND NOT s.is_return) AS has_label,
    EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = p.order_id AND l.status = 'confirmed') AS has_amazon,
    (SELECT bool_or(a.ships_to_warehouse) FROM finance.order_links l JOIN finance.amazon_orders a USING (amazon_order_id)
      WHERE l.bb_order_id = p.order_id AND l.status = 'confirmed') AS amazon_to_ldas,
    EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = p.order_id AND l.status = 'confirmed'
      AND NOT EXISTS (SELECT 1 FROM finance.amazon_orders a WHERE a.amazon_order_id = l.amazon_order_id)) AS amazon_email_missing,
    EXISTS (SELECT 1 FROM finance.v_order_lines i JOIN finance.sku_landed_cost c USING (sku) WHERE i.order_id = p.order_id) AS has_landed_cost
  FROM finance.v_order_pnl p)
SELECT f.*,
  CASE
    WHEN f.revenue > 0 AND f.refunds <= -f.revenue + 0.01           THEN 'refunded'
    WHEN f.has_amazon AND f.amazon_email_missing                      THEN 'flag_amazon_email_missing'
    WHEN f.has_label AND NOT f.has_amazon AND f.has_landed_cost       THEN 'own_stock'
    WHEN f.has_label AND NOT f.has_amazon                             THEN 'flag_label_no_amazon_no_cost'
    WHEN f.has_label AND f.amazon_to_ldas                             THEN 'amazon_to_warehouse'
    WHEN f.has_label AND f.has_amazon                                 THEN 'flag_label_but_amazon_to_customer'
    WHEN f.has_amazon AND f.amazon_to_ldas                            THEN 'flag_amazon_to_ldas_no_label'
    WHEN f.has_amazon                                                 THEN 'amazon_direct'
    WHEN f.order_date > now() - interval '2 days'                     THEN 'pending'
    ELSE 'unfulfilled'   -- no label, no Amazon order, not refunded: not fulfilled (Davinder: an issue, hurts BB metrics)
  END AS fulfilment_route
FROM f;
