// Reship parcels (Davinder 2026-12-03): a replacement label bought with ship_requests.reship (the journal's RESHIP)
// sends the order's units again from LDAS stock. Every cost of the second parcel is real: label (stallion_sync, by
// tracking), product (stock_cost) and packaging (packaging_cost). Shared SQL so both jobs see the same reships.
//
// A reship counts only when the order already has an earlier outbound label with another tracking number
// (a real second parcel). Window: from 2026-07-01. Lines = the reship's ship_lines, else all order lines.
//
// RESHIP_LINES_CTE defines: rs (order_id, tracking_number, created_at) and rl (+ sku, quantity).
export const RESHIP_LINES_CTE = `
  rs AS (
    SELECT DISTINCT ON (r.tracking_number) r.id, r.order_id, r.stallion_shipment_id, r.tracking_number, r.created_at, r.ship_lines
    FROM finance.ship_requests r
    WHERE r.reship AND r.action = 'buy' AND r.status = 'shipped' AND r.tracking_number IS NOT NULL
      AND coalesce(r.source, 'bestbuy') = 'bestbuy' AND r.created_at >= '2026-07-01'
      AND (EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.bb_order_id = r.order_id AND NOT s.is_return
                     AND s.tracking_number IS NOT NULL AND s.tracking_number <> r.tracking_number AND s.created_at < r.created_at)
        OR EXISTS (SELECT 1 FROM finance.ship_requests q WHERE q.order_id = r.order_id AND q.action = 'buy' AND NOT q.reship
                     AND q.status = 'shipped' AND q.tracking_number IS NOT NULL AND q.tracking_number <> r.tracking_number
                     AND q.created_at < r.created_at))
      -- a voided reship label never shipped a parcel
      AND NOT EXISTS (SELECT 1 FROM finance.label_tracking t WHERE t.tracking_number = r.tracking_number AND t.status = 'voided')
      AND NOT EXISTS (SELECT 1 FROM finance.ship_requests v WHERE v.action = 'void' AND v.status = 'voided'
                        AND v.stallion_shipment_id = r.stallion_shipment_id)
    ORDER BY r.tracking_number, r.id),
  rl AS (
    SELECT rs.order_id, rs.tracking_number, rs.created_at, x.sku, x.quantity
    FROM rs CROSS JOIN LATERAL (
      SELECT e->>'sku' sku, coalesce((e->>'quantity')::int, 1) quantity
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rs.ship_lines) = 'array' THEN rs.ship_lines ELSE '[]'::jsonb END) e
      UNION ALL
      SELECT i.sku, i.quantity FROM finance.v_order_lines i
      WHERE i.order_id = rs.order_id AND i.quantity > 0
        AND CASE WHEN jsonb_typeof(rs.ship_lines) = 'array' THEN jsonb_array_length(rs.ship_lines) ELSE 0 END = 0) x)`;

// A reship row whose parcel no longer qualifies (label voided) is zeroed, never deleted.
export const supersedeVoidedReships = (eventType: string) => `
  WITH ${RESHIP_LINES_CTE}
  UPDATE finance.cost_events e SET amount = 0, note = 'superseded: reship label voided or not a second parcel'
  WHERE e.event_type = '${eventType}' AND e.source_ref LIKE 'reship:%' AND e.amount <> 0
    AND NOT EXISTS (SELECT 1 FROM rs WHERE rs.order_id = e.order_id AND 'reship:' || rs.tracking_number = e.source_ref)`;
