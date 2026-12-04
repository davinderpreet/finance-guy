-- 032: real scan history for labels (Davinder 2026-12-04: "properly fix so more accurate info, better in decision making").
-- label_watch read only Stallion GET /shipments/{id}, which has the label's lifecycle status but no scans:
-- last_event was empty on every row and first_moved_at was "when we noticed", not when it happened.
-- e.g. 269211039-A / SE261128M6UE showed 'processing' while Stallion's page said "Received at Brampton ON" (Dec 3).
-- label_watch now also reads GET /tracking/{tracking_number}. Additive only: new columns + views redefined with
-- columns appended (old columns unchanged), so it is safe to apply before the new worker is deployed.

ALTER TABLE finance.label_tracking
  ADD COLUMN IF NOT EXISTS stallion_status      varchar,      -- raw GET /shipments/{id} status
  ADD COLUMN IF NOT EXISTS tracking_status      varchar,      -- raw GET /tracking/{tn} status
  ADD COLUMN IF NOT EXISTS dropped_off_at       timestamptz,  -- first physical scan (Stallion received it / carrier picked up)
  ADD COLUMN IF NOT EXISTS carrier_scan_at      timestamptz,  -- first carrier scan after Stallion
  ADD COLUMN IF NOT EXISTS events               jsonb,        -- scans, newest first [{status, description, location, at}]
  ADD COLUMN IF NOT EXISTS tracking_checked_at  timestamptz;  -- last successful /tracking read

-- Not dropped off: label bought 24h+ ago and no physical scan anywhere.
CREATE OR REPLACE VIEW finance.v_dropoff_missing AS
SELECT t.bb_order_id, t.tracking_number, t.carrier, t.status, t.label_created_at,
       round(extract(epoch FROM now() - t.label_created_at) / 3600) AS hours_since_label, t.last_event, t.checked_at,
       t.tracking_checked_at
FROM finance.label_tracking t
WHERE t.status = 'ready' AND t.dropped_off_at IS NULL AND t.label_created_at < now() - interval '24 hours'
ORDER BY t.label_created_at;

-- At Stallion, carrier hasn't scanned it: 24h+ since drop-off (label time when the drop-off scan is unknown).
CREATE OR REPLACE VIEW finance.v_at_stallion_not_scanned AS
SELECT t.bb_order_id, t.tracking_number, t.carrier, t.status, t.label_created_at,
       round(extract(epoch FROM now() - t.label_created_at) / 3600) AS hours_since_label, t.checked_at,
       t.dropped_off_at,
       round(extract(epoch FROM now() - coalesce(t.dropped_off_at, t.label_created_at)) / 3600) AS hours_at_stallion,
       t.last_event
FROM finance.label_tracking t
WHERE t.status = 'processing' AND coalesce(t.dropped_off_at, t.label_created_at) < now() - interval '24 hours'
ORDER BY coalesce(t.dropped_off_at, t.label_created_at);

-- Delay per label: label bought -> dropped off -> carrier scan -> delivered (hours). Rows tracked before 032 have
-- only the old "noticed" times until label_watch re-reads them.
CREATE OR REPLACE VIEW finance.v_label_timeline AS
SELECT t.bb_order_id, t.tracking_number, t.carrier, t.status,
       t.label_created_at, t.dropped_off_at, t.carrier_scan_at, t.delivered_at,
       round(extract(epoch FROM t.dropped_off_at - t.label_created_at) / 3600, 1)  AS h_label_to_dropoff,
       round(extract(epoch FROM t.carrier_scan_at - t.dropped_off_at) / 3600, 1)   AS h_dropoff_to_carrier,
       round(extract(epoch FROM t.delivered_at - t.carrier_scan_at) / 3600, 1)     AS h_carrier_to_delivered,
       round(extract(epoch FROM t.delivered_at - t.label_created_at) / 3600, 1)    AS h_label_to_delivered,
       t.last_event, t.last_event_at, t.tracking_checked_at IS NOT NULL AS has_scans
FROM finance.label_tracking t
WHERE t.status <> 'voided';
