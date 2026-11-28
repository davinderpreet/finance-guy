-- Applied 2026-11-25: seed revenue/commission ledger from existing BB sync data (idempotent)
INSERT INTO finance.cost_events (order_id,event_date,event_type,amount,source,source_ref,note)
SELECT i.order_id, o.order_date, 'revenue_item', i.line_total, 'mirakl', i.order_item_id, i.sku
FROM public.order_items i JOIN public.orders o USING (order_id)
WHERE o.order_date>='2026-01-01' AND o.status NOT IN ('CANCELED','REFUSED','WAITING_DEBIT_PAYMENT')
ON CONFLICT DO NOTHING;

INSERT INTO finance.cost_events (order_id,event_date,event_type,amount,source,source_ref,note)
SELECT i.order_id, o.order_date, 'commission', -i.commission_amount, 'mirakl', i.order_item_id, i.sku
FROM public.order_items i JOIN public.orders o USING (order_id)
WHERE o.order_date>='2026-01-01' AND o.status NOT IN ('CANCELED','REFUSED','WAITING_DEBIT_PAYMENT')
  AND COALESCE(i.commission_amount,0)<>0
ON CONFLICT DO NOTHING;

-- Orders with no order_items rows: revenue from order total (estimate), commission missing
INSERT INTO finance.cost_events (order_id,event_date,event_type,amount,is_estimate,source,source_ref,note)
SELECT o.order_id, o.order_date, 'revenue_item', o.total_amount - COALESCE(o.shipping_total,0), true, 'mirakl',
       o.order_id||'-total', 'no order_items row; commission missing'
FROM public.orders o
WHERE o.order_date>='2026-01-01' AND o.status NOT IN ('CANCELED','REFUSED','WAITING_DEBIT_PAYMENT')
  AND NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id=o.order_id)
ON CONFLICT DO NOTHING;

INSERT INTO finance.cost_events (order_id,event_date,event_type,amount,source,source_ref)
SELECT o.order_id, o.order_date, 'revenue_shipping', o.shipping_total, 'mirakl', o.order_id
FROM public.orders o
WHERE o.order_date>='2026-01-01' AND o.status NOT IN ('CANCELED','REFUSED','WAITING_DEBIT_PAYMENT')
  AND COALESCE(o.shipping_total,0)<>0
ON CONFLICT DO NOTHING;
