-- 024: drop-off check (Davinder 2026-12-01): "with orders like Intelcom we need to check through the API and confirm our drop-off".
-- label_watch polls Stallion GET /shipments/{id} for recent outbound labels and records the carrier status.
-- A label still 'ready' (carrier never scanned it) 24h+ after it was bought = parcel not dropped off / not picked up.
CREATE TABLE IF NOT EXISTS finance.label_tracking (
  stallion_shipment_id varchar PRIMARY KEY,
  tracking_number      varchar,
  bb_order_id          varchar,
  carrier              varchar,
  status               varchar,          -- Stallion: ready | processing | in_transit | delivered | voided | ...
  last_event           text,
  last_event_at        timestamptz,
  first_moved_at       timestamptz,      -- first time we saw it leave 'ready' (carrier has it)
  delivered_at         timestamptz,
  label_created_at     timestamptz,
  checked_at           timestamptz NOT NULL DEFAULT now(),
  raw                  jsonb
);

-- Labels the carrier has not scanned 24h+ after purchase (excludes voided / unpaid drafts).
CREATE OR REPLACE VIEW finance.v_dropoff_missing AS
SELECT t.bb_order_id, t.tracking_number, t.carrier, t.status, t.label_created_at,
       round(extract(epoch FROM now() - t.label_created_at) / 3600) AS hours_since_label,
       t.last_event, t.checked_at
FROM finance.label_tracking t
WHERE t.status IN ('ready', 'processing')
  AND t.label_created_at < now() - interval '24 hours'
ORDER BY t.label_created_at;

-- 2026-12-01 refinement: Stallion 'ready' = label made, Stallion never received the parcel (not dropped off);
-- 'processing' = Stallion has it, carrier hasn't scanned yet.
CREATE OR REPLACE VIEW finance.v_dropoff_missing AS
SELECT t.bb_order_id, t.tracking_number, t.carrier, t.status, t.label_created_at,
       round(extract(epoch FROM now() - t.label_created_at) / 3600) AS hours_since_label, t.last_event, t.checked_at
FROM finance.label_tracking t
WHERE t.status = 'ready' AND t.label_created_at < now() - interval '24 hours' ORDER BY t.label_created_at;

CREATE OR REPLACE VIEW finance.v_at_stallion_not_scanned AS
SELECT t.bb_order_id, t.tracking_number, t.carrier, t.status, t.label_created_at,
       round(extract(epoch FROM now() - t.label_created_at) / 3600) AS hours_since_label, t.checked_at
FROM finance.label_tracking t
WHERE t.status = 'processing' AND t.label_created_at < now() - interval '24 hours' ORDER BY t.label_created_at;
