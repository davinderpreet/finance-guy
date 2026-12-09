-- 038 Amazon delivery emails + 7-day rule view (Davinder 2026-12-09).
-- Amazon.ca sends no "Delivered" email for our orders. amazon_gmail now keeps out-for-delivery, delivery attempted,
-- delayed, new-ETA, delay-in-shipping and payment-declined emails as events. ops.v_7day_breach (created by hand
-- 2026-12-09) uses them: Amazon-direct orders out for delivery (no failed attempt after) count as delivered,
-- payment holds / failed attempts / ETA past day 7 get their own stage. Additive; safe to re-run.

CREATE TABLE IF NOT EXISTS finance.amazon_delivery_events (
  message_id      text PRIMARY KEY,               -- Gmail message id
  amazon_order_id varchar NOT NULL,
  kind            text NOT NULL,                  -- out_for_delivery | delivery_attempted | delivery_delayed | eta_update | ship_delay | payment_declined
  event_at        timestamptz NOT NULL,           -- email time
  eta_text        text,
  eta_date        date,                           -- latest date Amazon promised in this email
  detail          text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS amazon_delivery_events_order ON finance.amazon_delivery_events (amazon_order_id, event_at DESC);

-- One row per Amazon order: newest evidence.
CREATE OR REPLACE VIEW finance.v_amazon_delivery AS
SELECT e.amazon_order_id,
       max(e.event_at) FILTER (WHERE e.kind = 'out_for_delivery')   AS out_for_delivery_at,
       max(e.event_at) FILTER (WHERE e.kind = 'delivery_attempted') AS attempted_at,
       max(e.event_at) FILTER (WHERE e.kind = 'payment_declined')   AS payment_declined_at,
       max(e.event_at) FILTER (WHERE e.kind IN ('delivery_delayed','ship_delay','eta_update')) AS delayed_at,
       (array_agg(e.eta_date ORDER BY e.event_at DESC) FILTER (WHERE e.eta_date IS NOT NULL))[1] AS eta_date,
       (array_agg(e.kind ORDER BY e.event_at DESC))[1]  AS last_kind,
       max(e.event_at)                                  AS last_event_at,
       -- out for delivery 12h+ ago and no failed attempt after it = delivered (Amazon sends nothing more)
       (max(e.event_at) FILTER (WHERE e.kind = 'out_for_delivery') < now() - interval '12 hours'
        AND COALESCE(max(e.event_at) FILTER (WHERE e.kind = 'delivery_attempted'), '-infinity') < max(e.event_at) FILTER (WHERE e.kind = 'out_for_delivery'))
         AS probably_delivered,
       -- declined and nothing shipped since
       (max(e.event_at) FILTER (WHERE e.kind = 'payment_declined') IS NOT NULL
        AND COALESCE(a.status, 'ordered') = 'ordered'
        AND max(e.event_at) FILTER (WHERE e.kind = 'payment_declined') > now() - interval '10 days') AS payment_hold
  FROM finance.amazon_delivery_events e
  LEFT JOIN finance.amazon_orders a USING (amazon_order_id)
 GROUP BY e.amazon_order_id, a.status;

-- Re-read recent Amazon mail that was logged before these kinds existed (amazon_gmail re-reads 'retry' rows, max 45 days back).
-- Run this UPDATE only once the amazon_gmail code from PR #6 is deployed: older code re-reads all mail since Jan 1 on 'retry'.
UPDATE finance.ingest_log SET status = 'retry'
 WHERE source = 'gmail_amazon' AND status = 'ok' AND kind IN ('other', 'payment_declined')
   AND received_at > now() - interval '45 days';

CREATE OR REPLACE VIEW ops.v_7day_breach AS
WITH o AS (
  SELECT o.order_id, o.order_date, o.status, o.shipping_city, o.customer_province, o.total_amount,
         (o.order_date AT TIME ZONE 'America/Toronto')::date AS order_day,
         ((now() AT TIME ZONE 'America/Toronto')::date - (o.order_date AT TIME ZONE 'America/Toronto')::date) AS day_n
    FROM public.orders o
   WHERE o.status IN ('WAITING_ACCEPTANCE','WAITING_DEBIT_PAYMENT','SHIPPING','SHIPPED')
     AND o.order_date > now() - interval '60 days'
), lbl AS (   -- best outbound label per order: delivered first, then newest live label
  SELECT DISTINCT ON (t.bb_order_id) t.bb_order_id AS order_id, t.tracking_number, t.carrier,
         t.status AS label_status, t.label_created_at, t.dropped_off_at, t.carrier_scan_at, t.delivered_at,
         t.last_event, t.last_event_at
    FROM finance.label_tracking t
    LEFT JOIN finance.shipping_labels s ON s.tracking_number = t.tracking_number
   WHERE t.bb_order_id IN (SELECT order_id FROM o)
     AND COALESCE(s.is_return, false) = false
     AND COALESCE(t.status,'') <> 'voided'
   ORDER BY t.bb_order_id, (t.delivered_at IS NOT NULL OR t.status = 'delivered') DESC, t.label_created_at DESC NULLS LAST
), scan AS (
  SELECT bb_order_id AS order_id, max(scanned_at) AS dropoff_scanned_at
    FROM ops.label_scans WHERE mode = 'dropoff' AND bb_order_id IN (SELECT order_id FROM o) GROUP BY 1
), amz AS (
  SELECT k.bb_order_id AS order_id,
         bool_or(a.ships_to_warehouse) AS to_warehouse,
         bool_or(a.ships_to_warehouse IS FALSE) AS to_customer,
         string_agg(k.amazon_order_id || ' ' || COALESCE(a.status,'?'), ', ') AS amazon,
         bool_and(COALESCE(d.probably_delivered, false)) AS amz_delivered,
         bool_or(COALESCE(d.payment_hold, false)) AS amz_payment_hold,
         bool_or(d.last_kind = 'delivery_attempted') AS amz_attempted,
         max(d.eta_date) AS amz_eta,
         max(d.last_kind || ' ' || to_char(d.last_event_at AT TIME ZONE 'America/Toronto', 'Mon DD')) AS amz_event
    FROM finance.order_links k LEFT JOIN finance.amazon_orders a USING (amazon_order_id)
    LEFT JOIN finance.v_amazon_delivery d USING (amazon_order_id)
   WHERE k.status = 'confirmed' AND k.bb_order_id IN (SELECT order_id FROM o)
   GROUP BY 1
), hold AS (
  SELECT order_id, string_agg(kind || ': ' || COALESCE(reason,''), '; ') AS hold
    FROM finance.order_holds WHERE released_at IS NULL AND order_id IN (SELECT order_id FROM o) GROUP BY 1
), refund AS (
  SELECT p.order_id FROM finance.v_order_pnl p
   WHERE p.order_id IN (SELECT order_id FROM o) AND p.revenue > 0 AND p.refunds <= -p.revenue + 0.01
), x AS (
  SELECT o.*, lbl.tracking_number, lbl.carrier, lbl.label_status, lbl.label_created_at, lbl.carrier_scan_at,
         lbl.last_event, lbl.last_event_at, scan.dropoff_scanned_at, amz.amazon, hold.hold, amz.amz_eta, amz.amz_event,
         CASE
           WHEN hold.order_id IS NOT NULL                       THEN 'on_hold'
           WHEN lbl.label_status = 'in_transit'                 THEN 'in_transit'
           WHEN lbl.label_status = 'processing'                 THEN 'at_stallion'
           WHEN lbl.label_status = 'ready' AND scan.order_id IS NOT NULL THEN 'dropped_no_carrier_scan'
           WHEN lbl.label_status = 'ready'                      THEN 'label_not_dropped_off'
           WHEN lbl.order_id IS NOT NULL                        THEN 'shipped_no_tracking'
           WHEN amz.amz_payment_hold                            THEN 'amazon_payment_hold'   -- warehouse or direct: nothing ships until paid
           WHEN amz.to_customer AND amz.amz_attempted           THEN 'amazon_attempted'
           WHEN amz.to_customer AND amz.amz_eta > o.order_day + 7 THEN 'amazon_eta_late'
           WHEN amz.to_customer                                 THEN 'amazon_direct'
           WHEN amz.to_warehouse                                THEN 'amazon_to_warehouse_no_label'
           WHEN o.status = 'SHIPPED'                            THEN 'shipped_no_tracking'
           ELSE 'not_shipped'
         END AS stage
    FROM o
    LEFT JOIN lbl USING (order_id) LEFT JOIN scan USING (order_id) LEFT JOIN amz USING (order_id)
    LEFT JOIN hold USING (order_id)
   WHERE lbl.delivered_at IS NULL AND COALESCE(lbl.label_status,'') <> 'delivered'
     AND o.order_id NOT IN (SELECT order_id FROM refund)
     AND NOT (lbl.order_id IS NULL AND COALESCE(amz.to_customer, false) AND COALESCE(amz.amz_delivered, false))  -- Amazon out for delivery, no failed attempt after
     AND o.day_n >= 5
)
SELECT order_id,
       CASE WHEN day_n > 7 THEN 'BREACHED' WHEN day_n = 7 THEN 'DUE_TODAY' ELSE 'AT_RISK' END AS bucket,
       day_n,
       GREATEST(day_n - 7, 0) AS days_over,
       order_day,
       order_day + 7 AS deliver_by,
       status AS bb_status,
       stage,
       CASE WHEN stage IN ('amazon_payment_hold') THEN 'davinder'
            WHEN stage IN ('on_hold','in_transit','amazon_direct','amazon_attempted','amazon_eta_late') THEN 'cs_agent'
            ELSE 'order_manager' END AS owner,
       CASE stage
         WHEN 'on_hold'                      THEN 'Clear the hold today (' || hold || ')'
         WHEN 'not_shipped'                  THEN 'Ship today: source + buy label'
         WHEN 'amazon_to_warehouse_no_label' THEN 'Buy label as soon as Amazon parcel lands'
         WHEN 'label_not_dropped_off'        THEN 'Drop off today'
         WHEN 'dropped_no_carrier_scan'      THEN 'Chase Stallion: dropped off, no scan'
         WHEN 'at_stallion'                  THEN 'Chase Stallion handover to carrier'
         WHEN 'in_transit'                   THEN 'Chase carrier; update customer'
         WHEN 'amazon_direct'                THEN 'Check Amazon tracking; update customer'
         WHEN 'amazon_payment_hold'          THEN 'Amazon payment declined: fix card or cancel/reorder'
         WHEN 'amazon_attempted'             THEN 'Amazon delivery attempt failed: contact customer'
         WHEN 'amazon_eta_late'              THEN 'Amazon ETA past day 7: update customer, consider reorder'
         ELSE 'Find tracking; confirm shipped'
       END AS next_step,
       carrier, tracking_number, label_status, last_event, last_event_at, carrier_scan_at,
       dropoff_scanned_at, amazon, hold,
       shipping_city || ' ' || COALESCE(customer_province,'') AS ship_to,
       amz_eta, amz_event
  FROM x
 ORDER BY day_n DESC, order_date;

COMMENT ON VIEW ops.v_7day_breach IS 'Davinder 2026-12-09: every BB order delivered within 7 days of order date. Open orders day 5+ not delivered; bucket BREACHED/DUE_TODAY/AT_RISK. Amazon-direct delivery from finance.v_amazon_delivery (emails).';
