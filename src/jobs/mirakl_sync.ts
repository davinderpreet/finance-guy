// Piece 1 — Mirakl sync: shop reference (Amazon order #), tracking, refunds, and missing order lines.
// Writes ONLY to finance.*. Safe to re-run.
import { db, getCursor, setCursor, setError } from "../db.js";
import { upsertEvents, type LedgerEvent } from "../lib/ledger.js";
import { listOrdersUpdated, getOrders, extractAmazonOrderIds, type MiraklOrder } from "../lib/mirakl.js";

const SOURCE = "mirakl_orders";
const EXCLUDED = new Set(["CANCELED", "REFUSED", "WAITING_DEBIT_PAYMENT"]);
const BACKFILL_FROM = process.env.BACKFILL_FROM ?? "2026-01-01T00:00:00Z";

export interface Mapped {
  ref: { order_id: string; shop_reference: string | null; tracking_number: string | null; carrier: string | null };
  amazonIds: string[];
  refundEvents: LedgerEvent[];
  lineEvents: LedgerEvent[]; // only used when public.order_items is missing this order
  lines: { order_line_id: string; sku: string | null; quantity: number; line_total: number; state: string | null; title: string | null }[];
}

/** Pure mapping of one Mirakl order -> what we store. Unit-tested. */
export function mapOrder(o: MiraklOrder): Mapped {
  const ref = {
    order_id: o.order_id,
    shop_reference: o.references?.order_reference_for_seller?.trim() || null,
    tracking_number: o.shipping_tracking?.trim() || null,
    carrier: o.shipping_company ?? o.shipping_carrier_code ?? null,
  };
  const refundEvents: LedgerEvent[] = [];
  const lineEvents: LedgerEvent[] = [];
  const lines: Mapped["lines"] = [];
  const counted = !EXCLUDED.has(o.order_state);
  let shipping = 0;

  for (const l of o.order_lines ?? []) {
    const ship = Number(l.shipping_price ?? 0);
    const itemRevenue = l.total_price != null ? Number(l.total_price) - ship : Number(l.price ?? 0);
    shipping += ship;
    lines.push({ order_line_id: String(l.order_line_id), sku: l.offer_sku ?? null, quantity: Number(l.quantity ?? 1),
                 line_total: itemRevenue, state: l.order_line_state ?? null, title: l.product_title ?? null });
    if (counted && l.order_line_state !== "CANCELED" && l.order_line_state !== "REFUSED") {
      lineEvents.push({ order_id: o.order_id, event_date: o.created_date, event_type: "revenue_item", amount: itemRevenue,
        source: "mirakl", source_ref: l.order_line_id, note: l.offer_sku ?? null });
      if (l.total_commission) lineEvents.push({ order_id: o.order_id, event_date: o.created_date, event_type: "commission",
        amount: -Number(l.total_commission), source: "mirakl", source_ref: l.order_line_id, note: l.offer_sku ?? null });
    }
    for (const r of l.refunds ?? []) {
      if (r.state && !["REFUNDED", "PAID"].includes(r.state)) continue; // skip pending/refused refunds
      const when = r.created_date ?? o.last_updated_date ?? o.created_date;
      const refunded = Number(r.amount ?? 0) + Number(r.shipping_amount ?? 0);
      if (refunded) refundEvents.push({ order_id: o.order_id, event_date: when, event_type: "customer_refund", amount: -refunded,
        source: "mirakl", source_ref: String(r.id), note: [l.offer_sku, r.reason_code].filter(Boolean).join(" ") || null });
      const commBack = Number(r.commission_total_amount ?? r.commission_amount ?? 0);
      if (commBack) refundEvents.push({ order_id: o.order_id, event_date: when, event_type: "commission_refund", amount: commBack,
        source: "mirakl", source_ref: String(r.id), note: l.offer_sku ?? null });
    }
  }
  if (counted && shipping) lineEvents.push({ order_id: o.order_id, event_date: o.created_date, event_type: "revenue_shipping",
    amount: shipping, source: "mirakl", source_ref: o.order_id });
  return { ref, amazonIds: extractAmazonOrderIds(o), refundEvents, lineEvents, lines };
}

async function store(orders: MiraklOrder[], dry: boolean) {
  const pool = db();
  const ids = orders.map((o) => o.order_id);
  const missing = new Set<string>(
    (await pool.query(
      `SELECT o FROM unnest($1::varchar[]) o WHERE NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id=o)`, [ids],
    )).rows.map((r) => r.o),
  );
  const stats = { orders: orders.length, refs: 0, withShopRef: 0, links: 0, refundEvents: 0, gapOrdersFilled: 0 };
  const client = await pool.connect();
  try {
    if (!dry) await client.query("BEGIN");
    for (const o of orders) {
      const m = mapOrder(o);
      if (m.ref.shop_reference) stats.withShopRef++;
      if (dry) { stats.refs++; stats.links += m.amazonIds.length; stats.refundEvents += m.refundEvents.length;
        if (missing.has(o.order_id)) stats.gapOrdersFilled++; continue; }

      await client.query(
        `INSERT INTO finance.bb_order_refs (order_id, shop_reference, tracking_number, carrier, synced_at)
         VALUES ($1,$2,$3,$4,now())
         ON CONFLICT (order_id) DO UPDATE SET shop_reference=EXCLUDED.shop_reference,
           tracking_number=COALESCE(EXCLUDED.tracking_number, finance.bb_order_refs.tracking_number),
           carrier=COALESCE(EXCLUDED.carrier, finance.bb_order_refs.carrier), synced_at=now()`,
        [m.ref.order_id, m.ref.shop_reference, m.ref.tracking_number, m.ref.carrier]);
      stats.refs++;

      for (const amz of m.amazonIds) {
        // Shop reference is the truth: confirm it, and reject any different auto-suggestion for this BB order.
        await client.query(
          `INSERT INTO finance.order_links (bb_order_id, amazon_order_id, method, confidence, status, reviewed_by)
           VALUES ($1,$2,'shop_reference',1,'confirmed','shop_reference')
           ON CONFLICT (bb_order_id, amazon_order_id) DO UPDATE
             SET method='shop_reference', confidence=1, status='confirmed', reviewed_by='shop_reference'
             WHERE finance.order_links.reviewed_by IS DISTINCT FROM 'rule:black_own_stock'`, [o.order_id, amz]);
        stats.links++;
      }
      if (m.amazonIds.length) await client.query(
        `UPDATE finance.order_links SET status='rejected', reviewed_by='shop_reference'
         WHERE bb_order_id=$1 AND method='auto' AND NOT (amazon_order_id = ANY($2::varchar[]))`, [o.order_id, m.amazonIds]);

      stats.refundEvents += await upsertEvents(client, m.refundEvents);
      for (const ln of m.lines) await client.query(
        `INSERT INTO finance.order_lines (order_id, order_line_id, sku, quantity, line_total, state, product_title) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (order_line_id) DO UPDATE SET sku=EXCLUDED.sku, quantity=EXCLUDED.quantity, line_total=EXCLUDED.line_total,
           state=EXCLUDED.state, product_title=COALESCE(EXCLUDED.product_title, finance.order_lines.product_title)`,
        [o.order_id, ln.order_line_id, ln.sku, ln.quantity, ln.line_total, ln.state, ln.title]);

      // Revenue + commission for EVERY order (2026-11-29 fix: new orders were only getting revenue when missing from
      // public.order_items, so recent orders showed $0 revenue). Idempotent: source_ref = order_line_id = order_item_id.
      if (m.lineEvents.length) await upsertEvents(client, m.lineEvents);
      if (missing.has(o.order_id) && m.lineEvents.length) {
        // Supersede the order-total estimate written by the seed.
        await upsertEvents(client, [{ order_id: o.order_id, event_date: o.created_date, event_type: "revenue_item", amount: 0,
          source: "mirakl", source_ref: `${o.order_id}-total`, note: "superseded by Mirakl order lines" }]);
        stats.gapOrdersFilled++;
      }
    }
    if (!dry) await client.query("COMMIT");
  } catch (e) {
    if (!dry) await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  return stats;
}

export async function run(args: string[]) {
  const dry = args.includes("--dry");
  const pool = db();

  const probeIds = args.find((a) => a.startsWith("--probe="))?.slice(8);
  if (probeIds) {
    // Deep-scan specific orders for anything that looks like an Amazon order # and print where it lives.
    const orders = await getOrders(probeIds.split(","));
    for (const o of orders) {
      const hits: string[] = [];
      const walk = (v: unknown, path: string) => {
        if (typeof v === "string" && /\d{3}-\d{7}-\d{7}/.test(v)) hits.push(`${path} = ${v}`);
        else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
        else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
      };
      walk(o, "");
      console.log(`PROBE ${o.order_id} state=${o.order_state} refs=${JSON.stringify(o.references)} ` +
        `order_additional_fields=${JSON.stringify((o as any).order_additional_fields)} ` +
        `line_additional_fields=${JSON.stringify(o.order_lines?.map((l: any) => l.order_line_additional_fields))} ` +
        `tracking=${o.shipping_tracking} carrier=${o.shipping_company}`);
      console.log(`PROBE ${o.order_id} AMAZON_HITS ${hits.length ? hits.join(" | ") : "NONE"}`);
    }
    return;
  }

  if (args.includes("--probe")) {
    // Show raw JSON for the 3 most recent orders that have a seller reference, to confirm field paths.
    const since = new Date(Date.now() - 3 * 864e5).toISOString();
    let shown = 0;
    for await (const o of listOrdersUpdated(since)) {
      if (o.references?.order_reference_for_seller || shown === 0) {
        console.log(JSON.stringify(o, null, 2));
        console.log("→ mapped:", JSON.stringify(mapOrder(o), null, 2));
        if (++shown >= 3) break;
      }
    }
    return;
  }

  const linesSince = args.find((a) => a.startsWith("--lines-since="))?.split("=")[1];
  if (linesSince) {
    // Re-read orders since a date to capture order lines (sku, qty, title) into finance.order_lines.
    const ids = (await pool.query(`SELECT order_id FROM public.orders WHERE order_date >= $1 ORDER BY order_date DESC`, [linesSince])).rows.map((r) => r.order_id);
    console.log(`lines-since ${linesSince}: ${ids.length} orders`);
    for (let i = 0; i < ids.length; i += 500) console.log(await store(await getOrders(ids.slice(i, i + 500)), dry));
    return;
  }
  if (args.includes("--fill-gaps")) {
    // Re-pull orders that have no public.order_items rows (1,387 in 2026).
    const ids = (await pool.query(
      `SELECT o.order_id FROM public.orders o WHERE o.order_date >= $1
         AND o.status NOT IN ('CANCELED','REFUSED','WAITING_DEBIT_PAYMENT')
         AND NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id=o.order_id)`, [BACKFILL_FROM])).rows.map((r) => r.order_id);
    console.log(`gap orders: ${ids.length}`);
    const orders = await getOrders(ids);
    console.log(await store(orders, dry));
    return;
  }

  const backfill = args.includes("--backfill");
  const cursor = backfill ? BACKFILL_FROM : (await getCursor(SOURCE)) ?? BACKFILL_FROM;
  // Re-read the last hour each run to be safe; writes are idempotent.
  const from = new Date(new Date(cursor).getTime() - 3600e3).toISOString();
  const started = new Date().toISOString();
  console.log(`mirakl_sync from ${from}${dry ? " (dry)" : ""}`);
  try {
    let batch: MiraklOrder[] = [];
    let maxUpdated = cursor;
    const total = { orders: 0, refs: 0, withShopRef: 0, links: 0, refundEvents: 0, gapOrdersFilled: 0 };
    for await (const o of listOrdersUpdated(from)) {
      batch.push(o);
      if (o.last_updated_date && o.last_updated_date > maxUpdated) maxUpdated = o.last_updated_date;
      if (batch.length >= 200) { add(total, await store(batch, dry)); batch = []; }
    }
    if (batch.length) add(total, await store(batch, dry));
    console.log(total);
    if (!dry) await setCursor(SOURCE, maxUpdated > cursor ? maxUpdated : started);
  } catch (e: any) {
    if (!dry) await setError(SOURCE, String(e?.message ?? e));
    throw e;
  }
}

function add(t: Record<string, number>, s: Record<string, number>) { for (const k in s) t[k] = (t[k] ?? 0) + (s[k] ?? 0); }
