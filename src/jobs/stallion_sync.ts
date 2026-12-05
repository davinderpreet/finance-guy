// Piece 4 — Stallion labels -> finance.shipping_labels + ledger events (label / return_label / label_adjustment).
// Truth: billing transactions (what was actually charged). Order link: shipment.order_id (Stallion stores the BB order id),
// fallback tracking number (bb_order_refs) then recipient name + postal code.
// Cost = pre-tax subtotal + non-recoverable PST/QST (GST/HST on labels is recoverable).
import { db, getCursor, setCursor, setError } from "../db.js";
import { upsertEvents, type LedgerEvent } from "../lib/ledger.js";
import { stallionConfigured, stallionGet, stallionList, mapShipment, mapTransaction } from "../lib/stallion.js";

const SOURCE = "stallion";
const ts = (s: string | null) => (s ? new Date(s).getTime() : 0);

export async function run(args: string[]) {
  if (!stallionConfigured()) { console.log("stallion_sync: STALLION_API_TOKEN not set — skipping"); return; }

  if (args.includes("--probe")) {
    for (const [path, mapper] of [["/shipments", mapShipment], ["/billing/transactions", mapTransaction]] as const) {
      try {
        const r = await stallionGet(path, { page: 1, per_page: 3 });
        const rows: any[] = r.data ?? [];
        console.log(`STALLION_PROBE ${path} meta=${JSON.stringify(r?.meta ?? null)} rows=${rows.length}`);
        rows.slice(0, 2).forEach((row, i) => console.log(`STALLION_PROBE ${path}[${i}] MAPPED ${JSON.stringify((mapper as any)(row))}`));
      } catch (e: any) { console.log(`STALLION_PROBE ${path} ERROR ${e?.message ?? e}`); }
    }
    return;
  }
  if (process.env.STALLION_SYNC !== "1" && !args.includes("--force")) {
    console.log("stallion_sync: disabled (set STALLION_SYNC=1)"); return;
  }

  const pool = db();
  const cursor = args.includes("--backfill") ? null : await getCursor(SOURCE);
  // Re-read 3 days each run: adjustments/refunds land after the label. Writes are idempotent.
  const since = cursor ? ts(cursor) - 3 * 864e5 : ts(process.env.BACKFILL_FROM ?? "2026-01-01");
  const stats = { labels: 0, linkedByOrderId: 0, linkedByTracking: 0, linkedByName: 0, unlinked: 0,
                  payments: 0, adjustments: 0, refunds: 0, topups: 0, events: 0 };
  let newest = cursor ?? new Date(since).toISOString();
  try {
    // --txns-since=YYYY-MM-DD: only (re)read billing transactions into finance.stallion_txns (backfill for the Stallion Desk).
    const txnsArg = args.find((a) => a.startsWith("--txns-since="));
    const txnsOnly = !!txnsArg;
    // First run after migration 034: backfill finance.stallion_txns from Jul 1 (ledger writes are idempotent).
    const txnsEmpty = !(await pool.query("SELECT 1 FROM finance.stallion_txns LIMIT 1")).rowCount;
    const txnSince = txnsArg ? ts(txnsArg.split("=")[1]!) : txnsEmpty ? Math.min(since, ts("2026-07-01")) : since;
    // 1) Shipments: who the label was for.
    for await (const raw of (txnsOnly ? ([] as any[]) : stallionList("/shipments"))) {
      const l = mapShipment(raw);
      if (ts(l.created_at) < since) break;                                   // newest-first
      if (ts(l.created_at) > ts(newest)) newest = new Date(ts(l.created_at)).toISOString();
      stats.labels++;
      // Link priority: tracking typed on the BB order (BB side is truth) > Stallion order id > recipient name + postal. Davinder's team sometimes types the wrong order id in Stallion.
      let order: string | null = null;
      if (l.tracking) {
        order = (await pool.query("SELECT order_id FROM finance.bb_order_refs WHERE upper(tracking_number)=upper($1) LIMIT 1", [l.tracking])).rows[0]?.order_id ?? null;
        if (order) stats.linkedByTracking++;
      }
      if (!order && l.order_ref) {
        // (no postal check: return/warehouse labels legitimately go to a different address)
        order = (await pool.query(`SELECT order_id FROM public.orders WHERE order_id = $1`, [l.order_ref])).rows[0]?.order_id ?? null;
        if (order) stats.linkedByOrderId++;
      }
      if (!order && l.to_name && l.to_postal) {
        const r = await pool.query(
          `SELECT order_id FROM public.orders
           WHERE left(replace(upper(shipping_postal_code),' ',''),3) = left(replace(upper($1),' ',''),3)
             AND (lower(customer_name) = lower($2) OR lower(customer_last_name || ' ' || customer_first_name) = lower($2))
             AND order_date BETWEEN $3::timestamptz - interval '45 days' AND $3::timestamptz + interval '1 day'
           ORDER BY order_date DESC LIMIT 2`, [l.to_postal, l.to_name, l.created_at]);
        if (r.rowCount === 1) { order = r.rows[0].order_id; stats.linkedByName++; }
      }
      if (!order) stats.unlinked++;
      await pool.query(
        `INSERT INTO finance.shipping_labels (stallion_shipment_id, tracking_number, bb_order_id, is_return, label_cost, total_cost, created_at, raw, ship_code)
         VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)
         ON CONFLICT (stallion_shipment_id) DO UPDATE SET tracking_number=EXCLUDED.tracking_number,
           ship_code=COALESCE(EXCLUDED.ship_code, finance.shipping_labels.ship_code),
           bb_order_id=EXCLUDED.bb_order_id, is_return=EXCLUDED.is_return,
           label_cost=COALESCE(finance.shipping_labels.label_cost, EXCLUDED.label_cost), created_at=EXCLUDED.created_at`,
        [l.shipment_id, l.tracking, order, l.is_return, l.cost, l.created_at,
         JSON.stringify({ status: l.status, order_ref: l.order_ref, to_postal: l.to_postal, total_paid: l.total_paid, tax: l.tax }), l.ship_code]);
    }

    // 2) Billing transactions: actual charges, adjustments, refunds, top-ups.
    for await (const raw of stallionList("/billing/transactions")) {
      const t = mapTransaction(raw);
      if (ts(t.created_at) < txnSince) break;
      const when = t.created_at ?? new Date().toISOString();
      // Stallion Desk: keep every transaction as reported (void refunds and claim credits are matched per shipment).
      await pool.query(`INSERT INTO finance.stallion_txns (id, shipment_id, type, category, action, subtotal, total, reason, created_at)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO UPDATE SET total=EXCLUDED.total, reason=EXCLUDED.reason`,
        [t.id, t.shipment_id, t.type, t.category, t.action, t.subtotal, t.total, t.reason, when]);
      if (txnsOnly) continue;
      if (t.type === "credits_added" || (t.category === "payment" && !t.shipment_id)) {
        stats.topups++;
        await pool.query(`INSERT INTO finance.cash_movements (move_date, direction, category, amount, source_ref)
                          VALUES ($1,'out','stallion_topup',$2,$3) ON CONFLICT (category, source_ref) DO NOTHING`, [when, t.total, t.id]);
        continue;
      }
      if (!t.shipment_id) continue;
      const cost = Math.round((t.subtotal + t.nonrecoverable_tax) * 100) / 100;     // pre-tax + PST/QST
      if (t.type === "shipment_payment") {
        stats.payments++;
        await pool.query(`UPDATE finance.shipping_labels SET label_cost=$2, total_cost=$2 + adjustments WHERE stallion_shipment_id=$1`, [t.shipment_id, cost]);
        continue;
      }
      // Anything else tied to a shipment: carrier adjustment (subtract = extra charge) or refund/void (add = money back).
      const signed = t.action === "add" ? cost : -cost;                              // ledger sign: + in, - out
      if (t.action === "add") stats.refunds++; else stats.adjustments++;
      const ord = (await pool.query("SELECT bb_order_id FROM finance.shipping_labels WHERE stallion_shipment_id=$1", [t.shipment_id])).rows[0]?.bb_order_id;
      if (ord) stats.events += await upsertEvents(pool, [{ order_id: ord, event_date: when, event_type: "label_adjustment",
        amount: signed, source: "stallion", source_ref: t.id, note: `${t.type}: ${t.reason ?? ""}`.slice(0, 200) }]);
    }

    if (txnsOnly) { console.log("stallion_sync --txns-since", stats); return; }
    // 3a) A label re-linked to another order: zero the old order's label event (never delete).
    await pool.query(`
      UPDATE finance.cost_events e SET amount = 0, note = 'label moved to ' || coalesce(s.bb_order_id, 'no order')
      FROM finance.shipping_labels s
      WHERE e.source = 'stallion' AND e.event_type IN ('label','return_label') AND e.source_ref = s.stallion_shipment_id
        AND e.order_id IS DISTINCT FROM s.bb_order_id AND e.amount <> 0`);
    // 3) One ledger event per linked label (cost from billing when available).
    const ev: LedgerEvent[] = (await pool.query(
      `SELECT stallion_shipment_id, bb_order_id, is_return, label_cost, created_at FROM finance.shipping_labels
       WHERE bb_order_id IS NOT NULL AND label_cost IS NOT NULL`)).rows.map((r) => ({
        order_id: r.bb_order_id, event_date: r.created_at ?? new Date(), event_type: r.is_return ? "return_label" : "label",
        amount: -Number(r.label_cost), source: "stallion", source_ref: String(r.stallion_shipment_id), note: null,
      }));
    stats.events += await upsertEvents(pool, ev);

    console.log("stallion_sync", stats);
    await setCursor(SOURCE, newest);
  } catch (e: any) {
    await setError(SOURCE, String(e?.message ?? e));
    throw e;
  }
}
