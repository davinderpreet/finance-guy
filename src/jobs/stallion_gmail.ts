// Stallion Desk inbox (hourly, slow lane) — Davinder 2026-12-05.
// Reads hello@stallionexpress.ca notifications (claims, returns ready for pickup, end of free storage, postage expiring,
// ops issues) into finance.stallion_cases, one row per (kind, ref), linked to the label / Best Buy order when possible.
// Read-only on Gmail. Safe to re-run: a message already stored on a case is skipped.
import { db, getCursor, setCursor, setError } from "../db.js";
import { gmailConfigured, searchMessageIds, getMessage } from "../lib/gmail.js";
import { parseStallionEmail } from "../lib/stallionEmail.js";
import { stallionConfigured, stallionGet } from "../lib/stallion.js";

const SOURCE = "stallion_gmail";
const BASE_Q = 'from:stallionexpress.ca -subject:"sign-in code" -subject:"Credit Receipt" -subject:"Agreement"';

export async function run(args: string[]) {
  if (!(await gmailConfigured())) { console.log("stallion_gmail: Gmail not connected — skipping"); return; }
  const pool = db(), dry = args.includes("--dry");
  const cursor = args.includes("--backfill") ? null : await getCursor(SOURCE);
  // Gmail after: is day-precise; re-read 2 days, skip messages already stored.
  const from = cursor ? new Date(new Date(cursor).getTime() - 2 * 864e5) : new Date("2026-07-01");
  const q = `${BASE_Q} after:${from.toISOString().slice(0, 10).replace(/-/g, "/")}`;
  const stats = { emails: 0, skipped: 0, events: 0, ignored: 0, linked: 0 };
  try {
    const seen = new Set<string>((await pool.query(`SELECT unnest(gmail_ids) id FROM finance.stallion_cases`)).rows.map((r) => r.id));
    const ids: string[] = [];
    for await (const id of searchMessageIds(q)) ids.push(id);
    ids.reverse();                                            // oldest first, so the latest status wins
    for (const id of ids) {
      if (seen.has(id)) { stats.skipped++; continue; }
      stats.emails++;
      const mail = await getMessage(id);
      const events = parseStallionEmail(mail.subject, mail.text);
      if (!events.length) { stats.ignored++; continue; }
      for (const e of events) {
        stats.events++;
        if (dry) { console.log(`stallion_gmail dry ${mail.date.toISOString()} ${JSON.stringify(e)}`); continue; }
        // Link to a label: return ids carry the tracking number; claims/postage/ops carry the ship code.
        const lbl = (await pool.query(
          `SELECT stallion_shipment_id::text sid, bb_order_id, tracking_number FROM finance.shipping_labels
           WHERE ($1::text IS NOT NULL AND upper(tracking_number) = upper($1)) OR (ship_code = $2) LIMIT 1`,
          [e.tracking, e.ref])).rows[0];
        if (lbl) stats.linked++;
        const due = e.due_days != null ? new Date(mail.date.getTime() + e.due_days * 864e5) : null;
        await pool.query(
          `INSERT INTO finance.stallion_cases (kind, ref, tracking, stallion_shipment_id, bb_order_id, status, due_at,
                                              first_email_at, last_email_at, emails, detail, gmail_ids)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,1,$9,ARRAY[$10])
           ON CONFLICT (kind, ref) DO UPDATE SET
             status = CASE WHEN EXCLUDED.last_email_at >= finance.stallion_cases.last_email_at THEN EXCLUDED.status ELSE finance.stallion_cases.status END,
             detail = CASE WHEN EXCLUDED.last_email_at >= finance.stallion_cases.last_email_at THEN EXCLUDED.detail ELSE finance.stallion_cases.detail END,
             due_at = COALESCE(LEAST(EXCLUDED.due_at, finance.stallion_cases.due_at), EXCLUDED.due_at, finance.stallion_cases.due_at),
             last_email_at = GREATEST(EXCLUDED.last_email_at, finance.stallion_cases.last_email_at),
             first_email_at = LEAST(EXCLUDED.first_email_at, finance.stallion_cases.first_email_at),
             tracking = COALESCE(finance.stallion_cases.tracking, EXCLUDED.tracking),
             stallion_shipment_id = COALESCE(finance.stallion_cases.stallion_shipment_id, EXCLUDED.stallion_shipment_id),
             bb_order_id = COALESCE(finance.stallion_cases.bb_order_id, EXCLUDED.bb_order_id),
             emails = finance.stallion_cases.emails + 1,
             gmail_ids = array_append(finance.stallion_cases.gmail_ids, $10),
             -- a new email on a resolved case (e.g. claim decided after we closed it) reopens it
             resolved_at = CASE WHEN EXCLUDED.last_email_at > coalesce(finance.stallion_cases.resolved_at, 'infinity') THEN NULL ELSE finance.stallion_cases.resolved_at END`,
          [e.kind, e.ref, e.tracking ?? lbl?.tracking_number ?? null, lbl?.sid ?? null, lbl?.bb_order_id ?? null, e.status, due,
           mail.date, e.detail, id]);
      }
    }
    // Ship codes for shipments that got money back (claim payouts, refunds): claim emails only carry the ship code,
    // and older labels were synced before ship_code was stored. Up to 100 lookups per run.
    if (!dry && stallionConfigured()) {
      const need = (await pool.query(`
        SELECT DISTINCT t.shipment_id FROM finance.stallion_txns t
        LEFT JOIN finance.shipping_labels s ON s.stallion_shipment_id::text = t.shipment_id
        WHERE t.type IN ('claim_payout','shipment_refunded') AND t.shipment_id IS NOT NULL
          AND (s.stallion_shipment_id IS NULL OR s.ship_code IS NULL) LIMIT 100`)).rows;
      for (const { shipment_id } of need) {
        try {
          const b = await stallionGet(`/shipments/${shipment_id}`);
          const sh = b?.data?.data ?? b?.data ?? b ?? {};
          if (!sh.ship_code) continue;
          const u = await pool.query(`UPDATE finance.shipping_labels SET ship_code=$2 WHERE stallion_shipment_id::text=$1`, [shipment_id, String(sh.ship_code)]);
          if (!u.rowCount) await pool.query(
            `INSERT INTO finance.shipping_labels (stallion_shipment_id, tracking_number, ship_code, created_at, raw)
             VALUES ($1,$2,$3,$4,$5) ON CONFLICT (stallion_shipment_id) DO UPDATE SET ship_code=EXCLUDED.ship_code`,
            [shipment_id, sh.tracking_code ?? null, String(sh.ship_code), sh.created_at ?? null,
             JSON.stringify({ status: sh.status ?? null, total_paid: sh.total_paid ?? null, from: "stallion_gmail ship_code fill" })]);
        } catch (e: any) { console.log(`stallion_gmail: ship_code for ${shipment_id}: ${String(e?.message ?? e).slice(0, 120)}`); }
      }
    }
    // Late links: labels synced after the email arrived.
    if (!dry) await pool.query(`
      UPDATE finance.stallion_cases c SET stallion_shipment_id = s.stallion_shipment_id::text, bb_order_id = coalesce(c.bb_order_id, s.bb_order_id),
             tracking = coalesce(c.tracking, s.tracking_number)
      FROM finance.shipping_labels s
      WHERE c.stallion_shipment_id IS NULL
        AND ((c.tracking IS NOT NULL AND upper(s.tracking_number) = upper(c.tracking)) OR s.ship_code = c.ref)`);
    console.log("stallion_gmail", stats);
    if (!dry) await setCursor(SOURCE, new Date().toISOString());
  } catch (e: any) {
    await setError(SOURCE, String(e?.message ?? e));
    throw e;
  }
}
