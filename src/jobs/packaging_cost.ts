// Piece 5b — packaging cost per Best Buy order.
// Only orders LDAS packed itself (a Stallion outbound label). Amazon direct-to-customer -> $0 packaging.
// cost = Σ lines Σ recipe(sku) qty_per_unit × qty × per-piece price at order date  +  Σ per-order items (sku='*').
// Orders with any SKU lacking a recipe get no event (stay missing_packaging -> daily brief).
import { db, setCursor, setError } from "../db.js";

export async function run(args: string[]) {
  const pool = db(), dry = args.includes("--dry");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const price = `(SELECT h.unit_cost FROM finance.packaging_price_history h WHERE h.uline_item_no = r.uline_item_no AND h.unit_cost IS NOT NULL
                    ORDER BY (h.invoice_date <= o.order_date::date) DESC, h.invoice_date DESC LIMIT 1)`;
    const recipe = (skuExpr: string) => `
      SELECT DISTINCT ON (r.uline_item_no) r.* FROM finance.sku_packaging r
      WHERE r.sku = ${skuExpr} AND r.effective_from <= o.order_date::date ORDER BY r.uline_item_no, r.effective_from DESC`;
    const packed = await c.query(`
      WITH o AS (
        SELECT p.order_id, p.order_date FROM finance.v_order_pnl p
        WHERE EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.bb_order_id = p.order_id AND NOT s.is_return)),
      lines AS (
        SELECT o.order_id, o.order_date, i.sku, i.quantity,
          (SELECT sum(r.qty_per_unit * i.quantity * ${price}) FROM (${recipe("i.sku")}) r) cost,
          EXISTS (SELECT 1 FROM finance.sku_packaging r WHERE r.sku = i.sku AND r.effective_from <= o.order_date::date) has_recipe
        FROM o JOIN public.order_items i ON i.order_id = o.order_id),
      per_order AS (
        SELECT o.order_id, coalesce((SELECT sum(r.qty_per_unit * ${price}) FROM (${recipe("'*'")}) r), 0) cost FROM o),
      tot AS (
        SELECT l.order_id, min(l.order_date) order_date, sum(l.cost) + max(po.cost) cost, bool_and(l.has_recipe) ok
        FROM lines l JOIN per_order po USING (order_id) GROUP BY l.order_id)
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, source, source_ref, note)
      SELECT order_id, order_date, 'packaging', -round(cost, 2), 'recipe', 'packaging', 'uline recipe' FROM tot WHERE ok AND cost IS NOT NULL
      ON CONFLICT (order_id, event_type, source, source_ref) DO UPDATE SET amount = EXCLUDED.amount
      WHERE finance.cost_events.amount IS DISTINCT FROM EXCLUDED.amount`);
    const direct = await c.query(`
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, source, source_ref, note)
      SELECT e.order_id, e.event_date, 'packaging', 0, 'amazon_direct', 'packaging', 'shipped by Amazon'
      FROM finance.cost_events e WHERE e.source = 'amazon_direct' AND e.event_type = 'label'
        AND NOT EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.bb_order_id = e.order_id AND NOT s.is_return)
      ON CONFLICT (order_id, event_type, source, source_ref) DO NOTHING`);
    const missing = (await c.query(`
      SELECT i.sku, count(DISTINCT i.order_id) orders FROM public.order_items i
      JOIN finance.shipping_labels s ON s.bb_order_id = i.order_id AND NOT s.is_return
      JOIN public.orders o ON o.order_id = i.order_id AND o.order_date >= '2026-01-01'
      WHERE NOT EXISTS (SELECT 1 FROM finance.sku_packaging r WHERE r.sku = i.sku)
      GROUP BY 1 ORDER BY 2 DESC LIMIT 15`)).rows;
    console.log("packaging_cost", { packedEvents: packed.rowCount, amazonDirect: direct.rowCount, skusWithoutRecipe: missing });
    if (dry) await c.query("ROLLBACK"); else { await c.query("COMMIT"); await setCursor("packaging_cost", new Date().toISOString()); }
  } catch (e: any) { await c.query("ROLLBACK"); await setError("packaging_cost", String(e?.message ?? e)); throw e; }
  finally { c.release(); }
}
