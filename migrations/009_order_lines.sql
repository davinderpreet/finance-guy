-- Order lines with quantity for every Mirakl order (public.order_items misses ~1,400 orders in 2026).
CREATE TABLE IF NOT EXISTS finance.order_lines (
  order_line_id varchar PRIMARY KEY,
  order_id      varchar NOT NULL,
  sku           varchar,
  quantity      integer NOT NULL DEFAULT 1,
  line_total    numeric(12,2),
  state         varchar
);
CREATE INDEX IF NOT EXISTS order_lines_order_idx ON finance.order_lines (order_id);

-- One place to read order lines: public.order_items when present, else finance.order_lines,
-- else the SKU on the revenue_item ledger rows (qty assumed 1 until mirakl_sync re-reads the order).
CREATE OR REPLACE VIEW finance.v_order_lines AS
SELECT i.order_id, i.sku, i.quantity, i.line_total, 'order_items' AS src FROM public.order_items i
UNION ALL
SELECT l.order_id, l.sku, l.quantity, l.line_total, 'mirakl' FROM finance.order_lines l
WHERE coalesce(l.state,'') NOT IN ('CANCELED','REFUSED')
  AND NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id = l.order_id)
UNION ALL
SELECT e.order_id, e.note, 1, e.amount, 'ledger' FROM finance.cost_events e
WHERE e.event_type = 'revenue_item' AND e.source = 'mirakl' AND e.note IS NOT NULL AND e.note NOT LIKE 'superseded%'
  AND NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id = e.order_id)
  AND NOT EXISTS (SELECT 1 FROM finance.order_lines l WHERE l.order_id = e.order_id);
