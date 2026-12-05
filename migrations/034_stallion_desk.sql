-- 034: Stallion Desk (Davinder 2026-12-05) — one owner for every dollar between LDAS and Stallion after a label exists:
-- void refunds (did the credit land?), claims (filed → approved/denied → money landed?), returns waiting at a Stallion
-- branch (pick up before storage fees), postage about to expire (use or void), Stallion ops issues.
-- Data: stallion_sync now keeps every billing transaction (finance.stallion_txns) and each label's ship_code;
-- stallion_gmail reads hello@stallionexpress.ca notifications into finance.stallion_cases.

ALTER TABLE finance.shipping_labels ADD COLUMN IF NOT EXISTS ship_code varchar;
CREATE INDEX IF NOT EXISTS shipping_labels_ship_code ON finance.shipping_labels (ship_code);
CREATE INDEX IF NOT EXISTS shipping_labels_tracking ON finance.shipping_labels (upper(tracking_number));

-- Every Stallion billing transaction (payments, refunds/voids, claim credits, adjustments, top-ups), as Stallion reports it.
CREATE TABLE IF NOT EXISTS finance.stallion_txns (
  id           text PRIMARY KEY,
  shipment_id  text,
  type         text,
  category     text,
  action       text,           -- add = money back to us, subtract = charge
  subtotal     numeric(12,2),
  total        numeric(12,2),
  reason       text,
  created_at   timestamptz
);
CREATE INDEX IF NOT EXISTS stallion_txns_shipment ON finance.stallion_txns (shipment_id);

CREATE TABLE IF NOT EXISTS finance.stallion_cases (
  id                   bigserial PRIMARY KEY,
  kind                 text NOT NULL CHECK (kind IN ('claim','return_pickup','storage_fee','postage_expiring','ops_issue')),
  ref                  text NOT NULL,          -- ship code or return id
  tracking             text,
  stallion_shipment_id text,
  bb_order_id          text,
  status               text NOT NULL,
  due_at               timestamptz,
  first_email_at       timestamptz NOT NULL,
  last_email_at        timestamptz NOT NULL,
  emails               int NOT NULL DEFAULT 1,
  detail               text,
  gmail_ids            text[] NOT NULL DEFAULT '{}',
  resolved_at          timestamptz,
  resolved_by          text,
  resolution           text,
  UNIQUE (kind, ref)
);

INSERT INTO ops.agents (agent, display, entry_types) VALUES
  ('stallion_desk', 'Stallion Desk', ARRAY['CLAIM_FILED','CLAIM_UPDATE','CREDIT_LANDED','CREDIT_MISSING','RETURN_PICKUP','NOTE','CORRECTION'])
ON CONFLICT (agent) DO NOTHING;

-- Close a case with what happened (picked up, voided, claim paid, nothing to do). Never deletes.
CREATE OR REPLACE FUNCTION ops.resolve_stallion_case(p_id bigint, p_agent text, p_resolution text)
RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  IF length(coalesce(trim(p_resolution), '')) < 5 THEN RAISE EXCEPTION 'resolution needed (what happened)'; END IF;
  UPDATE finance.stallion_cases SET resolved_at = now(), resolved_by = p_agent, resolution = trim(p_resolution)
  WHERE id = p_id AND resolved_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'no open case #%', p_id; END IF;
  RETURN 'case #' || p_id || ' resolved';
END $$;

-- The desk's whole worklist, one row per thing to chase, most urgent first.
CREATE OR REPLACE VIEW ops.v_stallion_desk AS
WITH lbl AS (
  SELECT s.stallion_shipment_id::text AS sid, s.tracking_number, s.ship_code, s.bb_order_id,
         nullif(s.raw->>'total_paid', '')::numeric AS total_paid, s.total_cost, s.created_at
  FROM finance.shipping_labels s
), credits AS (
  SELECT shipment_id, sum(total) FILTER (WHERE action = 'add') AS credited, max(created_at) FILTER (WHERE action = 'add') AS credited_at,
         string_agg(DISTINCT type, ',') FILTER (WHERE action = 'add') AS credit_types
  FROM finance.stallion_txns WHERE shipment_id IS NOT NULL GROUP BY shipment_id
), voids AS (
  SELECT DISTINCT ON (l.sid) l.sid, l.tracking_number, l.bb_order_id, l.total_paid,
         coalesce(r.updated_at, t.checked_at) AS voided_at
  FROM lbl l
  LEFT JOIN finance.ship_requests r ON r.action = 'void' AND r.status = 'voided' AND r.stallion_shipment_id::text = l.sid
  LEFT JOIN finance.label_tracking t ON t.stallion_shipment_id::text = l.sid
  WHERE r.id IS NOT NULL OR t.status = 'voided'
  ORDER BY l.sid, r.updated_at
)
SELECT 'void_refund'::text AS item, NULL::bigint AS case_id, v.tracking_number AS ref, v.bb_order_id AS order_id, v.tracking_number AS tracking,
       CASE WHEN c.credited IS NOT NULL THEN 'credit landed' WHEN v.voided_at < now() - interval '16 days' THEN 'CREDIT MISSING' ELSE 'waiting for credit' END AS status,
       coalesce(c.credited, v.total_paid) AS amount,
       v.voided_at AS opened_at, v.voided_at + interval '16 days' AS due_at,
       (c.credited IS NULL AND v.voided_at < now() - interval '16 days') AS overdue,
       CASE WHEN c.credited IS NOT NULL THEN 'none (credited ' || to_char(c.credited_at AT TIME ZONE 'America/Toronto', 'Mon DD') || ')'
            WHEN v.voided_at < now() - interval '16 days' THEN 'ask Stallion support for the void refund'
            ELSE 'wait; Stallion refunds ~14 days after void' END AS next_action,
       (c.credited IS NOT NULL) AS done
FROM voids v LEFT JOIN credits c ON c.shipment_id = v.sid
UNION ALL
SELECT sc.kind, sc.id, sc.ref, coalesce(sc.bb_order_id, l.bb_order_id), coalesce(sc.tracking, l.tracking_number),
       CASE WHEN sc.kind = 'claim' AND sc.status = 'approved' AND c.credited IS NOT NULL THEN 'approved, credit landed'
            WHEN sc.kind = 'claim' AND sc.status = 'approved' THEN 'approved, credit not seen yet'
            WHEN sc.kind = 'postage_expiring' AND lt.status IS NOT NULL AND lt.status NOT IN ('ready','unknown') THEN 'label ' || lt.status
            ELSE sc.status END,
       coalesce(c.credited, l.total_paid),
       sc.first_email_at, sc.due_at,
       (sc.due_at < now()),
       CASE sc.kind
         WHEN 'claim' THEN CASE WHEN sc.status = 'approved' AND c.credited IS NULL THEN 'check the claim credit lands; chase Stallion after 7 days'
                                WHEN sc.status = 'approved' THEN 'tell Finance the claim money landed, then resolve'
                                WHEN sc.status = 'denied' THEN 'tell Davinder (appeal or write off), then resolve'
                                ELSE 'wait for Stallion decision' END
         WHEN 'return_pickup' THEN 'get it picked up before storage fees (task to team), then resolve'
         WHEN 'storage_fee' THEN 'storage fees are charging: pick up today'
         WHEN 'postage_expiring' THEN CASE WHEN lt.status IS NOT NULL AND lt.status NOT IN ('ready','unknown') THEN 'nothing (label used/voided), resolve'
                                           ELSE 'use it or void it before it expires (task to order_manager)' END
         ELSE 'read the issue and decide (often a void request returned to our branch)' END,
       false
FROM finance.stallion_cases sc
LEFT JOIN lbl l ON (sc.stallion_shipment_id IS NOT NULL AND l.sid = sc.stallion_shipment_id)
                OR (sc.stallion_shipment_id IS NULL AND sc.tracking IS NOT NULL AND upper(l.tracking_number) = upper(sc.tracking))
                OR (sc.stallion_shipment_id IS NULL AND sc.tracking IS NULL AND l.ship_code = sc.ref)
LEFT JOIN credits c ON c.shipment_id = l.sid AND (sc.kind = 'claim')
LEFT JOIN finance.label_tracking lt ON lt.stallion_shipment_id::text = l.sid
WHERE sc.resolved_at IS NULL;
