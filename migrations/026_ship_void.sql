-- 026: void action (Davinder 2026-12-03): POST /shipments/{id}/void for a label Davinder names (e.g. order already
-- delivered by Amazon). Row carries stallion_shipment_id; status -> voided (Stallion refunds after carrier check).
ALTER TABLE finance.ship_requests DROP CONSTRAINT IF EXISTS ship_requests_action_check;
ALTER TABLE finance.ship_requests ADD CONSTRAINT ship_requests_action_check CHECK (action IN ('quote','buy','accept','void'));
