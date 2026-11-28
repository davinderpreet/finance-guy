// Piece 5a — ULINE order confirmations (Gmail) -> packaging prices + cash out.
// Per-piece cost = unit price / pieces per U/M (cartons). Prices are pre-tax; HST is recoverable.
import { db, setCursor, setError } from "../db.js";
import { gmailConfigured, searchMessageIds, getMessage } from "../lib/gmail.js";
import { parseUlineOrder } from "../lib/uline.js";

const Q = 'from:uline.ca subject:"ORDER CONFIRMATION" after:2024/12/01';

export async function run(args: string[]) {
  if (!(await gmailConfigured())) { console.log("uline_sync: Gmail not connected — skipping"); return; }
  const pool = db(), dry = args.includes("--dry");
  const stats = { emails: 0, orders: 0, lines: 0, unknownPackSize: [] as string[], failed: 0 };
  try {
    for await (const id of searchMessageIds(Q)) {
      stats.emails++;
      const mail = await getMessage(id);
      const o = parseUlineOrder(mail.text);
      if (!o || !o.lines.length) { stats.failed++; console.log(`uline_sync: could not parse ${id} "${mail.subject}"`); continue; }
      stats.orders++;
      if (dry) { console.log(JSON.stringify(o)); continue; }
      await pool.query(
        `INSERT INTO finance.uline_orders (order_no, order_date, subtotal, tax, total, source_msg_id) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (order_no) DO UPDATE SET subtotal=EXCLUDED.subtotal, tax=EXCLUDED.tax, total=EXCLUDED.total`,
        [o.order_no, o.order_date, o.subtotal, o.tax, o.total, id]);
      if (o.total) await pool.query(
        `INSERT INTO finance.cash_movements (move_date, direction, category, amount, source_ref) VALUES ($1,'out','uline',$2,$3)
         ON CONFLICT (category, source_ref) DO UPDATE SET amount=EXCLUDED.amount`, [o.order_date, o.total, o.order_no]);
      for (const l of o.lines) {
        stats.lines++;
        await pool.query(
          `INSERT INTO finance.packaging_materials (uline_item_no, description, uom, qty_per_uom)
           VALUES ($1,$2,$3::text, CASE WHEN $3::text='EA' THEN 1 END)
           ON CONFLICT (uline_item_no) DO UPDATE SET description=EXCLUDED.description, uom=EXCLUDED.uom,
             qty_per_uom=COALESCE(finance.packaging_materials.qty_per_uom, EXCLUDED.qty_per_uom)`,
          [l.item_no, l.description, l.uom]);
        await pool.query(
          `INSERT INTO finance.packaging_price_history (uline_item_no, invoice_no, invoice_date, qty, uom, price_per_uom, unit_cost)
           SELECT $1,$2,$3,$4,$5,$6, round($6 / NULLIF(m.qty_per_uom,0), 4) FROM finance.packaging_materials m WHERE m.uline_item_no=$1
           ON CONFLICT (uline_item_no, invoice_no) DO UPDATE SET qty=EXCLUDED.qty, price_per_uom=EXCLUDED.price_per_uom, unit_cost=EXCLUDED.unit_cost`,
          [l.item_no, o.order_no, o.order_date, l.qty, l.uom, l.unit_price]);
      }
    }
    if (!dry) {
      // Roll the latest price into packaging_materials (recompute per-piece in case pack size was added later).
      await pool.query(`UPDATE finance.packaging_price_history h SET unit_cost = round(h.price_per_uom / m.qty_per_uom, 4)
                        FROM finance.packaging_materials m WHERE m.uline_item_no=h.uline_item_no AND m.qty_per_uom > 0`);
      await pool.query(`
        UPDATE finance.packaging_materials m SET price_per_uom=h.price_per_uom, unit_cost=h.unit_cost,
               last_invoice_no=h.invoice_no, last_invoice_date=h.invoice_date
        FROM (SELECT DISTINCT ON (uline_item_no) * FROM finance.packaging_price_history ORDER BY uline_item_no, invoice_date DESC) h
        WHERE h.uline_item_no = m.uline_item_no`);
      stats.unknownPackSize = (await pool.query(
        `SELECT uline_item_no FROM finance.packaging_materials WHERE qty_per_uom IS NULL`)).rows.map((r) => r.uline_item_no);
      await setCursor("uline", new Date().toISOString());
    }
    console.log("uline_sync", stats);
  } catch (e: any) { await setError("uline", String(e?.message ?? e)); throw e; }
}
