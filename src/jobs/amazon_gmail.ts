// Piece 2 — Amazon.ca purchases & refunds from Gmail -> finance.amazon_* (+ tax split, cash movements).
// Writes ONLY to finance.*. Idempotent via finance.ingest_log.
import { db, getCursor, setCursor, setError } from "../db.js";
import { gmailConfigured, searchMessageIds, getMessage } from "../lib/gmail.js";
import { parseOrderEmail, parseLegacyOrderEmail, parseRefundEmail, classify, parseDeliveryEmail, DELIVERY_KINDS, type EmailKind } from "../lib/amazonEmail.js";
import { splitTax, splitRefund, type Rate } from "../lib/tax.js";

const SOURCE = "gmail_amazon";
const RETRY_MAX_DAYS = 45;
const SENDERS = "from:(auto-confirm@amazon.ca OR return@amazon.ca OR order-update@amazon.ca OR payments-update@amazon.ca OR payments-messages@amazon.ca OR shipment-tracking@amazon.ca OR no-reply@amazon.ca)";
// no-reply@ (2026-12-09): "Delivery estimate update" / "Delay in shipping" emails. Its other mail classifies as "other" and is skipped.

export async function run(args: string[]) {
  if (!(await gmailConfigured())) { console.log("amazon_gmail: Gmail not connected yet (open the worker URL → Connect Gmail) — skipping"); return; }
  const dry = args.includes("--dry");
  const pool = db();
  const rates = new Map<string, Rate>(
    (await pool.query("SELECT province, recoverable_pct, nonrecoverable_pct FROM finance.tax_rates")).rows
      .map((r) => [r.province, { recoverable_pct: Number(r.recoverable_pct), nonrecoverable_pct: Number(r.nonrecoverable_pct) }]),
  );
  // Messages marked 'retry' (set when a parser learns a new email format) are re-read from the oldest one, never more
  // than 45 days back (Davinder 2026-12-09: "don't backfill too much"). A full re-read only with --backfill.
  const backfill = args.includes("--backfill");
  const retryFrom: Date | null = (await pool.query(
    "SELECT min(received_at) AS d FROM finance.ingest_log WHERE source = 'gmail_amazon' AND status = 'retry'")).rows[0]?.d ?? null;
  const cursor = backfill ? null : await getCursor(SOURCE);
  // Gmail 'after:' is day-granular; re-read 2 days, ingest_log de-dupes.
  let since = cursor ? new Date(new Date(cursor).getTime() - 2 * 864e5) : new Date(process.env.BACKFILL_FROM ?? "2026-01-01");
  if (retryFrom && !backfill) {
    const floor = new Date(Date.now() - RETRY_MAX_DAYS * 864e5);
    const from = new Date(Math.max(new Date(retryFrom).getTime() - 864e5, floor.getTime()));
    if (from < since) since = from;
  }
  const q = `${SENDERS} after:${since.toISOString().slice(0, 10).replace(/-/g, "/")}`;
  console.log(`amazon_gmail q="${q}"${dry ? " (dry)" : ""}`);

  const stats = { seen: 0, skipped: 0, orders: 0, refunds: 0, other: 0, delivery: 0, failed: 0, taxMismatch: 0 };
  let newest = cursor ?? since.toISOString();
  try {
    const ids: string[] = [];
    for await (const id of searchMessageIds(q)) ids.push(id);
    const done = new Set<string>((await pool.query(
      "SELECT message_id FROM finance.ingest_log WHERE message_id = ANY($1) AND status='ok'", [ids])).rows.map((r) => r.message_id));
    console.log(`amazon_gmail: ${ids.length} messages, ${done.size} already processed`);

    for (const id of ids) {
      stats.seen++;
      if (done.has(id)) { stats.skipped++; continue; }
      await new Promise((r) => setTimeout(r, 120)); // stay well under Gmail's per-user quota
      let kind = "other", ref: string | null = null, received: Date | null = null;
      try {
        const m = await getMessage(id);
        received = m.date;
        if (m.date.toISOString() > newest) newest = m.date.toISOString();
        kind = classify(m.from, m.subject);
        if (dry) {
          if (DELIVERY_KINDS.includes(kind as EmailKind)) console.log(`amazon_gmail dry ${kind}:`, JSON.stringify(parseDeliveryEmail(kind as EmailKind, m.text, m.subject, m.date)));
          stats.other++; continue;
        }

        if (kind === "order") {
          let parsed: any[] = parseOrderEmail(m.text);
          if (!parsed.length) {
            // Older format (no item lines): one item = the subject's title, priced pre-tax from the total.
            const lg = parseLegacyOrderEmail(m.text, m.subject);
            if (lg) {
              const r = lg.ship_to_province ? rates.get(lg.ship_to_province) ?? null : null;
              const pct = r ? Number(r.recoverable_pct) + Number(r.nonrecoverable_pct) : 0.13;
              const unit = Math.round((lg.total_charged! / (1 + pct)) * 100) / 100;
              lg.items = [{ title: lg.title ?? "(title not in email)", quantity: 1, unit_price: unit }];
              lg.item_subtotal = unit;
              parsed = [lg];
              if (lg.po) await pool.query(
                `INSERT INTO finance.order_links (bb_order_id, amazon_order_id, method, confidence, status, cost_share)
                 SELECT $1, $2, 'amazon_po', 1, 'confirmed', 1 FROM public.orders o WHERE o.order_id = $1
                   AND NOT EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = $1 AND l.amazon_order_id = $2)`,
                [lg.po, lg.amazon_order_id]);
            }
          }
          if (!parsed.length || parsed.some((p) => !p.items.length || p.total_charged == null)) throw new Error("order email did not parse");
          for (const p of parsed) {
            ref = p.amazon_order_id;
            const rate = p.ship_to_province ? rates.get(p.ship_to_province) ?? null : null;
            const t = splitTax(p.items, 0, p.total_charged!, rate);
            if (t.tax_check !== "ok") stats.taxMismatch++; // discount_applied / extra_charge / unknown_province
            const c = await pool.connect();
            try {
              await c.query("BEGIN");
              await c.query(
                `INSERT INTO finance.amazon_orders (amazon_order_id, order_date, ship_to_name, ship_to_city, ship_to_province,
                   ships_to_warehouse, is_business, item_subtotal, total_charged, tax_estimate, tax_total, tax_recoverable,
                   tax_nonrecoverable, tax_expected, tax_check, source_msg_id, raw, pretax_cost, discount)
                 VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$9,$10,$11,$12,$13,$14,$15,$16,$17)
                 ON CONFLICT (amazon_order_id) DO UPDATE SET ship_to_name=EXCLUDED.ship_to_name, ship_to_city=EXCLUDED.ship_to_city,
                   ship_to_province=EXCLUDED.ship_to_province, ships_to_warehouse=EXCLUDED.ships_to_warehouse,
                   is_business = finance.amazon_orders.is_business OR EXCLUDED.is_business,
                   item_subtotal=EXCLUDED.item_subtotal, total_charged=EXCLUDED.total_charged, tax_estimate=EXCLUDED.tax_estimate,
                   tax_total=EXCLUDED.tax_total, tax_recoverable=EXCLUDED.tax_recoverable, tax_nonrecoverable=EXCLUDED.tax_nonrecoverable,
                   tax_expected=EXCLUDED.tax_expected, tax_check=EXCLUDED.tax_check, source_msg_id=EXCLUDED.source_msg_id, raw=EXCLUDED.raw,
                   pretax_cost=EXCLUDED.pretax_cost, discount=EXCLUDED.discount`,
                [p.amazon_order_id, m.date, p.ship_to_name, p.ship_to_city, p.ship_to_province, p.ships_to_warehouse,
                 p.item_subtotal, p.total_charged, t.tax_total, t.tax_recoverable, t.tax_nonrecoverable, t.tax_expected, t.tax_check,
                 id, JSON.stringify({ items: p.items }), t.pretax_cost, t.discount]);
              // Insert items only once (keeps any learned bb_sku mapping on re-runs).
              const has = (await c.query("SELECT 1 FROM finance.amazon_order_items WHERE amazon_order_id=$1 LIMIT 1", [p.amazon_order_id])).rowCount;
              if (!has) for (const it of p.items) await c.query(
                "INSERT INTO finance.amazon_order_items (amazon_order_id, title, quantity, unit_price) VALUES ($1,$2,$3,$4)",
                [p.amazon_order_id, it.title, it.quantity, it.unit_price]);
              await c.query(
                `INSERT INTO finance.cash_movements (move_date, direction, category, amount, source_ref)
                 VALUES ($1,'out','amazon_purchase',$2,$3) ON CONFLICT (category, source_ref) DO UPDATE SET amount=EXCLUDED.amount`,
                [m.date, p.total_charged, p.amazon_order_id]);
              await c.query("COMMIT");
            } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
            stats.orders++;
          }
        } else if (kind === "refund") {
          const r = parseRefundEmail(m.text);
          if (!r) throw new Error("refund email did not parse");
          ref = r.amazon_order_id;
          const prov = (await pool.query("SELECT ship_to_province FROM finance.amazon_orders WHERE amazon_order_id=$1", [ref])).rows[0]?.ship_to_province;
          const s = splitRefund(r.total_refund, prov ? rates.get(prov) ?? null : rates.get("ON")!);
          await pool.query(
            `INSERT INTO finance.amazon_refunds (amazon_order_id, refund_date, amount, refund_pretax, refund_nonrecoverable_tax, reason, source_msg_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (source_msg_id) DO NOTHING`,
            [ref, m.date, r.total_refund, s.refund_pretax, s.refund_nonrecoverable_tax, m.subject.slice(0, 200), id]);
          await pool.query(
            `INSERT INTO finance.cash_movements (move_date, direction, category, amount, source_ref)
             VALUES ($1,'in','amazon_refund',$2,$3) ON CONFLICT (category, source_ref) DO NOTHING`, [m.date, r.total_refund, id]);
          stats.refunds++;
        } else {
          const ev = DELIVERY_KINDS.includes(kind as EmailKind) ? parseDeliveryEmail(kind as EmailKind, m.text, m.subject, m.date) : null;
          const oid = ev?.amazon_order_id ?? (m.subject + " " + m.text).match(/\d{3}-\d{7}-\d{7}/)?.[0] ?? null;
          ref = oid;
          if (oid && kind === "return_request") await pool.query("UPDATE finance.amazon_orders SET status='returned' WHERE amazon_order_id=$1", [oid]);
          if (oid && (kind === "shipped" || kind === "out_for_delivery" || kind === "delivery_attempted"))
            await pool.query("UPDATE finance.amazon_orders SET status='shipped' WHERE amazon_order_id=$1 AND status='ordered'", [oid]);
          // Delivery progress (Davinder 2026-12-09, 7-day rule): Amazon sends no "Delivered" email, so keep every
          // out-for-delivery / attempted / delayed / new-ETA / payment-declined email as an event. View: finance.v_amazon_delivery.
          {
            if (ev) {
              ref = ev.amazon_order_id;
              await pool.query(
                `INSERT INTO finance.amazon_delivery_events (message_id, amazon_order_id, kind, event_at, eta_text, eta_date, detail)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)
                 ON CONFLICT (message_id) DO UPDATE SET amazon_order_id=EXCLUDED.amazon_order_id, kind=EXCLUDED.kind,
                   eta_text=EXCLUDED.eta_text, eta_date=EXCLUDED.eta_date, detail=EXCLUDED.detail`,
                [id, ev.amazon_order_id, ev.kind, m.date, ev.eta_text, ev.eta_date, ev.detail]);
              stats.delivery++;
            }
          }
          stats.other++;
        }
        await logIngest(id, kind, "ok", ref, null, received);
      } catch (e: any) {
        stats.failed++;
        if (!dry) await logIngest(id, kind, "failed", ref, String(e?.message ?? e).slice(0, 500), received);
      }
      if (stats.seen % 200 === 0) console.log("amazon_gmail progress", stats);
    }
    console.log("amazon_gmail", stats);
    if (!dry) await setCursor(SOURCE, newest);
  } catch (e: any) {
    if (!dry) await setError(SOURCE, String(e?.message ?? e));
    throw e;
  }
}

async function logIngest(id: string, kind: string, status: string, ref: string | null, error: string | null, received: Date | null) {
  await db().query(
    `INSERT INTO finance.ingest_log (message_id, source, kind, status, ref, error, received_at) VALUES ($1,'gmail_amazon',$2,$3,$4,$5,$6)
     ON CONFLICT (message_id) DO UPDATE SET kind=EXCLUDED.kind, status=EXCLUDED.status, ref=EXCLUDED.ref, error=EXCLUDED.error, processed_at=now()`,
    [id, kind, status, ref, error, received]);
}
