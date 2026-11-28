// Piece 4 — Stallion labels -> finance.shipping_labels and `label` / `label_adjustment` / `return_label` ledger events.
// Match: label tracking == Best Buy order tracking (bb_order_refs, from Mirakl) -> fallback recipient name + postal code.
// Run `stallion_sync --probe` first: prints one raw shipment and one billing transaction so field mapping can be verified.
import { db, getCursor, setCursor, setError } from "../db.js";
import { upsertEvents, type LedgerEvent } from "../lib/ledger.js";
import { stallionConfigured, stallionGet, stallionList, mapShipment, mapTransaction } from "../lib/stallion.js";

const SOURCE = "stallion";

export async function run(args: string[]) {
  if (!stallionConfigured()) { console.log("stallion_sync: STALLION_API_TOKEN not set — skipping"); return; }

  if (args.includes("--probe")) {
    for (const [path, mapper] of [["/shipments", mapShipment], ["/billing/transactions", mapTransaction]] as const) {
      try {
        const r = await stallionGet(path, { page: 1, per_page: 3 });
        const rows: any[] = Array.isArray(r) ? r : r.data ?? [];
        console.log(`STALLION_PROBE ${path} keys=${JSON.stringify(Object.keys(r ?? {}))} meta=${JSON.stringify(r?.meta ?? null)} rows=${rows.length}`);
        rows.slice(0, 2).forEach((row, i) => {
          console.log(`STALLION_PROBE ${path}[${i}] RAW ${JSON.stringify(row).slice(0, 3500)}`);
          console.log(`STALLION_PROBE ${path}[${i}] MAPPED ${JSON.stringify((mapper as any)(row))}`);
        });
      } catch (e: any) { console.log(`STALLION_PROBE ${path} ERROR ${e?.message ?? e}`); }
    }
    return;
  }

  if (process.env.STALLION_SYNC !== "1" && !args.includes("--force")) {
    console.log("stallion_sync: waiting for field check (set STALLION_SYNC=1 after the probe is verified)");
    return;
  }

  const pool = db();
  const backfill = args.includes("--backfill");
  const cursor = backfill ? null : await getCursor(SOURCE);
  const since = cursor ?? process.env.BACKFILL_FROM ?? "2026-01-01";
  const stats = { shipments: 0, matchedTracking: 0, matchedName: 0, unmatched: 0, events: 0, adjustments: 0 };
  let newest = since;
  try {
    // 1) Labels
    const labels = [];
    for await (const raw of stallionList("/shipments")) {
      const l = mapShipment(raw);
      if (l.created_at && l.created_at < since) break;          // list is newest-first
      if (/void|cancel/i.test(l.status ?? "")) continue;
      labels.push({ l, raw });
      if (l.created_at && l.created_at > newest) newest = l.created_at;
    }
    stats.shipments = labels.length;

    for (const { l, raw } of labels) {
      // Match to Best Buy order
      let order: string | null = null;
      if (l.tracking) {
        order = (await pool.query("SELECT order_id FROM finance.bb_order_refs WHERE upper(tracking_number) = upper($1) LIMIT 1", [l.tracking])).rows[0]?.order_id ?? null;
        if (order) stats.matchedTracking++;
      }
      if (!order && l.order_ref) {
        order = (await pool.query("SELECT order_id FROM public.orders WHERE order_id = $1 OR order_id = $1 || '-A' LIMIT 1", [l.order_ref])).rows[0]?.order_id ?? null;
        if (order) stats.matchedTracking++;
      }
      if (!order && l.to_name && l.to_postal && l.created_at) {
        const r = await pool.query(
          `SELECT order_id FROM public.orders
           WHERE replace(upper(shipping_postal_code),' ','') = replace(upper($1),' ','')
             AND lower(customer_name) = lower($2)
             AND order_date BETWEEN $3::timestamptz - interval '30 days' AND $3::timestamptz + interval '1 day'
           ORDER BY order_date DESC LIMIT 2`, [l.to_postal, l.to_name, l.created_at]);
        if (r.rowCount === 1) { order = r.rows[0].order_id; stats.matchedName++; }
      }
      if (!order) stats.unmatched++;

      await pool.query(
        `INSERT INTO finance.shipping_labels (stallion_shipment_id, tracking_number, bb_order_id, is_return, label_cost, total_cost, created_at, raw)
         VALUES ($1,$2,$3,$4,$5,$5,$6,$7)
         ON CONFLICT (stallion_shipment_id) DO UPDATE SET tracking_number=EXCLUDED.tracking_number,
           bb_order_id=COALESCE(finance.shipping_labels.bb_order_id, EXCLUDED.bb_order_id), is_return=EXCLUDED.is_return,
           label_cost=EXCLUDED.label_cost, created_at=EXCLUDED.created_at, raw=EXCLUDED.raw,
           total_cost=EXCLUDED.label_cost + finance.shipping_labels.adjustments`,
        [l.shipment_id, l.tracking, order, l.is_return, l.cost, l.created_at, JSON.stringify(raw)]);
    }

    // 2) Carrier adjustments from billing transactions (matched by shipment_id)
    for await (const raw of stallionList("/billing/transactions")) {
      const t = mapTransaction(raw);
      if (t.created_at && t.created_at < since) break;
      if (!t.shipment_id || !/adjust/.test(t.type + " " + (t.reason ?? "").toLowerCase())) continue;
      await pool.query(
        `INSERT INTO finance.cash_movements (move_date, direction, category, amount, source_ref)
         VALUES ($1, $2, 'stallion_adjustment', $3, $4) ON CONFLICT (category, source_ref) DO NOTHING`,
        [t.created_at ?? new Date().toISOString(), (t.amount ?? 0) < 0 ? "in" : "out", Math.abs(t.amount ?? 0), t.id]);
      const ord = (await pool.query("SELECT bb_order_id FROM finance.shipping_labels WHERE stallion_shipment_id=$1", [t.shipment_id])).rows[0]?.bb_order_id;
      if (ord) {
        stats.adjustments++;
        stats.events += await upsertEvents(pool, [{ order_id: ord, event_date: t.created_at ?? new Date(), event_type: "label_adjustment",
          amount: -(t.amount ?? 0), source: "stallion", source_ref: t.id, note: t.reason }]);
      }
    }

    // 3) Ledger: one label event per matched label
    const ev: LedgerEvent[] = (await pool.query(
      `SELECT stallion_shipment_id, bb_order_id, is_return, label_cost, created_at FROM finance.shipping_labels
       WHERE bb_order_id IS NOT NULL AND label_cost IS NOT NULL`)).rows.map((r) => ({
        order_id: r.bb_order_id, event_date: r.created_at ?? new Date(), event_type: r.is_return ? "return_label" : "label",
        amount: -Number(r.label_cost), source: "stallion", source_ref: r.stallion_shipment_id, note: null,
      }));
    stats.events += await upsertEvents(pool, ev);

    console.log("stallion_sync", stats);
    await setCursor(SOURCE, newest);
  } catch (e: any) {
    await setError(SOURCE, String(e?.message ?? e));
    throw e;
  }
}
