// Piece 5b — packaging cost per Best Buy order.
// Only orders LDAS packed itself (a Stallion outbound label). Amazon direct-to-customer -> $0 packaging.
// cost = Σ lines Σ recipe(sku) qty_per_unit × qty × per-piece price at order date  +  Σ per-order items (sku='*').
// Reship (Davinder 2026-12-03): every reship parcel (lib/reship.ts) gets its own packaging event with the same recipe,
// priced at the reship date, source_ref 'reship:<tracking>'.
// SKUs without their own rule use sku='DEFAULT'. Line qty picks the rule (min_qty/max_qty). +wastage from finance.settings.
import { db, setCursor, setError } from "../db.js";
import { RESHIP_LINES_CTE, supersedeVoidedReships } from "../lib/reship.js";

export async function run(args: string[]) {
  const pool = db(), dry = args.includes("--dry");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const price = `(SELECT h.unit_cost FROM finance.packaging_price_history h WHERE h.uline_item_no = r.uline_item_no AND h.unit_cost IS NOT NULL
                    ORDER BY (h.invoice_date <= o.order_date::date) DESC, h.invoice_date DESC LIMIT 1)`;
    // Latest effective rule set for a SKU (falls back to 'DEFAULT'), filtered by the line quantity.
    const rules = (skuExpr: string, qtyExpr: string) => `
      SELECT r.* FROM finance.sku_packaging r
      WHERE r.sku = (CASE WHEN EXISTS (SELECT 1 FROM finance.sku_packaging x WHERE x.sku = ${skuExpr}) THEN ${skuExpr} ELSE 'DEFAULT' END)
        AND r.effective_from = (SELECT max(y.effective_from) FROM finance.sku_packaging y WHERE y.sku = r.sku AND y.effective_from <= o.order_date::date)
        AND ${qtyExpr} >= r.min_qty AND (r.max_qty IS NULL OR ${qtyExpr} <= r.max_qty)`;
    const packed = await c.query(`
      WITH w AS (SELECT 1 + coalesce((SELECT value::numeric FROM finance.settings WHERE key = 'packaging_wastage'), 0) f),
      o AS (
        SELECT p.order_id, p.order_date FROM finance.v_order_pnl p
        WHERE EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.bb_order_id = p.order_id AND NOT s.is_return)),
      lines AS (
        SELECT o.order_id, o.order_date,
          (SELECT sum(r.qty_per_unit * CASE WHEN r.per_unit THEN i.quantity ELSE 1 END * ${price}) FROM (${rules("i.sku", "i.quantity")}) r) cost
        FROM o JOIN finance.v_order_lines i ON i.order_id = o.order_id),
      per_order AS (
        SELECT o.order_id, coalesce((SELECT sum(r.qty_per_unit * ${price}) FROM (${rules("'*'", "1")}) r), 0) cost FROM o),
      tot AS (
        SELECT l.order_id, min(l.order_date) order_date, (coalesce(sum(l.cost), 0) + max(po.cost)) * (SELECT f FROM w) cost
        FROM lines l JOIN per_order po USING (order_id) GROUP BY l.order_id)
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, source, source_ref, note)
      SELECT order_id, order_date, 'packaging', -round(cost, 2), 'recipe', 'packaging', 'uline recipe +wastage' FROM tot
      ON CONFLICT (order_id, event_type, source, source_ref) DO UPDATE SET amount = EXCLUDED.amount
      WHERE finance.cost_events.amount IS DISTINCT FROM EXCLUDED.amount`);
    // Second parcel of a reship: same recipe (lines + per-order items + wastage), priced at the reship date.
    const reship = await c.query(`
      WITH ${RESHIP_LINES_CTE},
      w AS (SELECT 1 + coalesce((SELECT value::numeric FROM finance.settings WHERE key = 'packaging_wastage'), 0) f),
      o AS (SELECT rs.order_id, rs.tracking_number, rs.created_at order_date FROM rs),
      lines AS (
        SELECT o.order_id, o.tracking_number,
          (SELECT sum(r.qty_per_unit * CASE WHEN r.per_unit THEN i.quantity ELSE 1 END * ${price}) FROM (${rules("i.sku", "i.quantity")}) r) cost
        FROM o JOIN rl i ON i.order_id = o.order_id AND i.tracking_number = o.tracking_number),
      per_order AS (
        SELECT o.order_id, o.tracking_number, o.order_date,
               coalesce((SELECT sum(r.qty_per_unit * ${price}) FROM (${rules("'*'", "1")}) r), 0) cost FROM o),
      tot AS (
        SELECT l.order_id, l.tracking_number, min(po.order_date) at, (coalesce(sum(l.cost), 0) + max(po.cost)) * (SELECT f FROM w) cost
        FROM lines l JOIN per_order po USING (order_id, tracking_number) GROUP BY l.order_id, l.tracking_number)
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, source, source_ref, note)
      SELECT order_id, at, 'packaging', -round(cost, 2), 'recipe', 'reship:' || tracking_number,
             'reship parcel ' || tracking_number || ': uline recipe +wastage' FROM tot
      ON CONFLICT (order_id, event_type, source, source_ref) DO UPDATE SET amount = EXCLUDED.amount, note = EXCLUDED.note
      WHERE finance.cost_events.amount IS DISTINCT FROM EXCLUDED.amount`);
    const reshipVoided = await c.query(supersedeVoidedReships("packaging"));
    const direct = await c.query(`
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, source, source_ref, note)
      SELECT e.order_id, e.event_date, 'packaging', 0, 'amazon_direct', 'packaging', 'shipped by Amazon'
      FROM finance.cost_events e WHERE e.source = 'amazon_direct' AND e.event_type = 'label'
        AND NOT EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.bb_order_id = e.order_id AND NOT s.is_return)
      ON CONFLICT (order_id, event_type, source, source_ref) DO NOTHING`);
    const missing = (await c.query(`
      SELECT i.sku, count(DISTINCT i.order_id) orders FROM finance.v_order_lines i
      JOIN finance.shipping_labels s ON s.bb_order_id = i.order_id AND NOT s.is_return
      JOIN public.orders o ON o.order_id = i.order_id AND o.order_date >= '2026-01-01'
      WHERE NOT EXISTS (SELECT 1 FROM finance.sku_packaging r WHERE r.sku = i.sku)  -- these use the DEFAULT mailer
      GROUP BY 1 ORDER BY 2 DESC LIMIT 15`)).rows;
    console.log("packaging_cost", { packedEvents: packed.rowCount, reshipParcels: reship.rowCount, reshipVoided: reshipVoided.rowCount, amazonDirect: direct.rowCount, topSkusOnDefault: missing });
    if (dry) await c.query("ROLLBACK"); else { await c.query("COMMIT"); await setCursor("packaging_cost", new Date().toISOString()); }
  } catch (e: any) { await c.query("ROLLBACK"); await setError("packaging_cost", String(e?.message ?? e)); throw e; }
  finally { c.release(); }
}
