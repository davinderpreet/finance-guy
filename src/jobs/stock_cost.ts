// Product cost for orders shipped from LDAS stock (Stallion label, no Amazon order linked to the BB order).
// 1) sku_landed_cost (own-brand stock: TH11, G7...) -> own_stock_cost, actual.
// 2) else the SKU's average Amazon unit cost (ex recoverable tax) from linked single-SKU orders,
//    last 120 days if available, else all of 2026 -> own_stock_cost, is_estimate=true.
// If an Amazon link is confirmed later, the stock cost is set to 0 (never deleted) -- except mixed orders,
// where own-stock lines keep their landed cost and the Amazon order covers the other lines.
// Fully refunded own-stock orders get a restock_credit (item comes back; Davinder 2026-11-28).
// Reship (Davinder 2026-12-03): a replacement label (ship_requests.reship, the journal's RESHIP marker) sends a
// second unit from LDAS stock under the same order -> one more own_stock_cost at landed cost per reship label,
// source_ref 'reship:<tracking>'. Only when an earlier outbound label exists (a real second parcel), from 2026-07-01.
// A reshipped SKU without a landed cost posts nothing and is listed (reshipsNeedingCost) -- never an average.
import { db, setCursor, setError } from "../db.js";

export async function run(args: string[]) {
  const pool = db(), dry = args.includes("--dry");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`
      CREATE TEMP TABLE sku_unit ON COMMIT DROP AS
      WITH linkcost AS (
        SELECT l.bb_order_id order_id, max(a.order_date) amz_date,
               sum((coalesce(a.pretax_cost, a.item_subtotal + coalesce(a.shipping_charged,0)) + coalesce(a.tax_nonrecoverable,0)) * l.cost_share) cost
        FROM finance.order_links l JOIN finance.amazon_orders a USING (amazon_order_id)
        WHERE l.status = 'confirmed' GROUP BY 1),
      single AS (
        SELECT i.sku, i.quantity, lc.cost, lc.amz_date FROM linkcost lc JOIN finance.v_order_lines i USING (order_id)
        WHERE i.quantity > 0 AND (SELECT count(*) FROM finance.v_order_lines j WHERE j.order_id = i.order_id) = 1)
      SELECT sku,
        coalesce(sum(cost) FILTER (WHERE amz_date > now() - interval '120 days') / nullif(sum(quantity) FILTER (WHERE amz_date > now() - interval '120 days'), 0),
                 sum(cost) / nullif(sum(quantity), 0)) unit_cost,
        count(*) samples
      FROM single GROUP BY sku`);
    const posted = await c.query(`
      WITH o AS (
        SELECT p.order_id, p.order_date,
               EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = p.order_id AND l.status = 'confirmed') linked
        FROM finance.v_order_pnl p
        WHERE EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.bb_order_id = p.order_id AND NOT s.is_return)),
      lines0 AS (
        SELECT o.order_id, o.order_date, o.linked, i.sku, i.quantity,
          (SELECT lc.unit_cost FROM finance.sku_landed_cost lc WHERE lc.sku = i.sku AND lc.effective_from <= o.order_date::date
           ORDER BY lc.effective_from DESC LIMIT 1) landed,
          u.unit_cost avg_cost
        FROM o JOIN finance.v_order_lines i USING (order_id) LEFT JOIN sku_unit u ON u.sku = i.sku),
      -- Mixed order (Davinder 2026-11-28): own-stock lines (landed cost) ship from the warehouse alongside
      -- Amazon-bought lines. The Amazon order pays for the non-stock lines only; stock lines keep landed cost.
      mixed AS (
        SELECT order_id FROM lines0 WHERE linked GROUP BY order_id
        HAVING bool_or(landed IS NOT NULL) AND bool_or(landed IS NULL)),
      lines AS (
        SELECT * FROM lines0 WHERE NOT linked
        UNION ALL
        SELECT l.* FROM lines0 l JOIN mixed USING (order_id) WHERE l.landed IS NOT NULL)
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, is_estimate, source, source_ref, note)
      SELECT order_id, min(order_date), 'own_stock_cost', -round(sum(quantity * coalesce(landed, avg_cost)), 2),
             bool_or(landed IS NULL), 'stock', 'stock',
             CASE WHEN bool_and(landed IS NOT NULL) THEN 'landed cost' ELSE 'sku avg Amazon cost' END
      FROM lines GROUP BY order_id
      HAVING bool_and(coalesce(landed, avg_cost) IS NOT NULL)
      ON CONFLICT (order_id, event_type, source, source_ref) DO UPDATE SET amount = EXCLUDED.amount, is_estimate = EXCLUDED.is_estimate, note = EXCLUDED.note
      WHERE finance.cost_events.amount IS DISTINCT FROM EXCLUDED.amount OR finance.cost_events.is_estimate IS DISTINCT FROM EXCLUDED.is_estimate`);
    // Reship units: one more unit of every shipped line (or the reship's own ship_lines) at landed cost.
    const reshipSql = `
      WITH rs AS (
        SELECT DISTINCT ON (r.tracking_number) r.id, r.order_id, r.tracking_number, r.created_at, r.ship_lines
        FROM finance.ship_requests r
        WHERE r.reship AND r.action = 'buy' AND r.status = 'shipped' AND r.tracking_number IS NOT NULL
          AND coalesce(r.source, 'bestbuy') = 'bestbuy' AND r.created_at >= '2026-07-01'
          AND (EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.bb_order_id = r.order_id AND NOT s.is_return
                         AND s.tracking_number IS NOT NULL AND s.tracking_number <> r.tracking_number AND s.created_at < r.created_at)
            OR EXISTS (SELECT 1 FROM finance.ship_requests q WHERE q.order_id = r.order_id AND q.action = 'buy' AND NOT q.reship
                         AND q.status = 'shipped' AND q.tracking_number IS NOT NULL AND q.tracking_number <> r.tracking_number
                         AND q.created_at < r.created_at))
        ORDER BY r.tracking_number, r.id),
      rl AS (
        SELECT rs.order_id, rs.tracking_number, rs.created_at, x.sku, x.quantity
        FROM rs CROSS JOIN LATERAL (
          SELECT e->>'sku' sku, coalesce((e->>'quantity')::int, 1) quantity
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rs.ship_lines) = 'array' THEN rs.ship_lines ELSE '[]'::jsonb END) e
          UNION ALL
          SELECT i.sku, i.quantity FROM finance.v_order_lines i
          WHERE i.order_id = rs.order_id AND i.quantity > 0
            AND CASE WHEN jsonb_typeof(rs.ship_lines) = 'array' THEN jsonb_array_length(rs.ship_lines) ELSE 0 END = 0) x),
      priced AS (
        SELECT rl.*, (SELECT lc.unit_cost FROM finance.sku_landed_cost lc WHERE lc.sku = rl.sku
                      AND lc.effective_from <= rl.created_at::date ORDER BY lc.effective_from DESC LIMIT 1) landed
        FROM rl)`;
    const reship = await c.query(`${reshipSql}
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, is_estimate, source, source_ref, note)
      SELECT order_id, min(created_at), 'own_stock_cost', -round(sum(quantity * landed), 2), false, 'stock',
             'reship:' || tracking_number, 'reship unit (landed cost), label ' || tracking_number
      FROM priced GROUP BY order_id, tracking_number
      HAVING bool_and(landed IS NOT NULL)
      ON CONFLICT (order_id, event_type, source, source_ref) DO UPDATE SET amount = EXCLUDED.amount, is_estimate = EXCLUDED.is_estimate, note = EXCLUDED.note
      WHERE finance.cost_events.amount IS DISTINCT FROM EXCLUDED.amount OR finance.cost_events.is_estimate IS DISTINCT FROM EXCLUDED.is_estimate`);
    const reshipNoCost = (await c.query(`${reshipSql}
      SELECT order_id, tracking_number, array_agg(sku) FILTER (WHERE landed IS NULL) skus
      FROM priced GROUP BY order_id, tracking_number HAVING NOT bool_and(landed IS NOT NULL)`)).rows;
    const superseded = await c.query(`
      UPDATE finance.cost_events e SET amount = 0, note = 'superseded: Amazon link confirmed'
      WHERE e.event_type = 'own_stock_cost' AND e.source = 'stock' AND e.source_ref = 'stock' AND e.amount <> 0
        AND EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = e.order_id AND l.status = 'confirmed')
        AND NOT (EXISTS (SELECT 1 FROM finance.v_order_lines i JOIN finance.sku_landed_cost lc ON lc.sku = i.sku WHERE i.order_id = e.order_id)
             AND EXISTS (SELECT 1 FROM finance.v_order_lines i WHERE i.order_id = e.order_id
                         AND NOT EXISTS (SELECT 1 FROM finance.sku_landed_cost lc WHERE lc.sku = i.sku)))`);
    // Own-stock order fully refunded -> the item comes back to the warehouse: credit the product cost back.
    // Outbound label + packaging stay as a loss; the return label (if any) is its own return_label event.
    const restock = await c.query(`
      WITH r AS (
        SELECT e.order_id, sum(e.amount) cost,
               (SELECT sum(x.amount) FROM finance.cost_events x WHERE x.order_id = e.order_id AND x.event_type = 'customer_refund') refunded,
               (SELECT sum(x.amount) FROM finance.cost_events x WHERE x.order_id = e.order_id AND x.event_type = 'revenue_item') revenue,
               (SELECT max(x.event_date) FROM finance.cost_events x WHERE x.order_id = e.order_id AND x.event_type = 'customer_refund') refund_date
        FROM finance.cost_events e WHERE e.event_type = 'own_stock_cost' AND e.source_ref = 'stock' GROUP BY e.order_id)
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, is_estimate, source, source_ref, note)
      SELECT order_id, refund_date, 'restock_credit', -cost, false, 'stock', 'restock', 'own stock returned to warehouse'
      FROM r WHERE cost < 0 AND revenue > 0 AND -coalesce(refunded, 0) >= 0.95 * revenue
      ON CONFLICT (order_id, event_type, source, source_ref) DO UPDATE SET amount = EXCLUDED.amount
      WHERE finance.cost_events.amount IS DISTINCT FROM EXCLUDED.amount`);
    const noCost = (await c.query(`
      SELECT i.sku, count(DISTINCT i.order_id) orders FROM finance.v_order_lines i
      JOIN finance.shipping_labels s ON s.bb_order_id = i.order_id AND NOT s.is_return
      WHERE NOT EXISTS (SELECT 1 FROM finance.cost_events e WHERE e.order_id = i.order_id AND e.event_type IN ('own_stock_cost','amazon_cost'))
        AND NOT EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = i.order_id AND l.status = 'confirmed')
        AND NOT EXISTS (SELECT 1 FROM sku_unit u WHERE u.sku = i.sku)
        AND NOT EXISTS (SELECT 1 FROM finance.sku_landed_cost lc WHERE lc.sku = i.sku)
      GROUP BY 1 ORDER BY 2 DESC LIMIT 20`)).rows;
    console.log("stock_cost", { posted: posted.rowCount, reshipUnits: reship.rowCount, reshipsNeedingCost: reshipNoCost, superseded: superseded.rowCount, restockCredits: restock.rowCount, skusNeedingCost: noCost });
    if (dry) await c.query("ROLLBACK"); else { await c.query("COMMIT"); await setCursor("stock_cost", new Date().toISOString()); }
  } catch (e: any) { await c.query("ROLLBACK"); await setError("stock_cost", String(e?.message ?? e)); throw e; }
  finally { c.release(); }
}
