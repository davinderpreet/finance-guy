// label_watch (hourly) — Davinder 2026-12-01: confirm every label we bought was actually dropped off / scanned.
// Polls Stallion GET /shipments/{id} for outbound labels from the last 14 days that are not delivered yet and
// records the carrier status in finance.label_tracking. finance.v_dropoff_missing lists labels still 'ready'
// (Stallion never received the parcel) 24h+ after purchase; v_at_stallion_not_scanned = Stallion has it ('processing')
// but the carrier hasn't scanned it yet. Read-only on Stallion; safe to re-run.
// On demand: app_settings 'label_watch_now' = true | ["SE...","SW..."] (picked up by ship_queue within a minute).
import { db, setCursor } from "../db.js";
import { stallionConfigured, stallionGet } from "../lib/stallion.js";

const MAX_PER_RUN = Number(process.env.LABEL_WATCH_MAX ?? 600);
const FINAL = ["delivered", "voided", "cancelled", "canceled", "returned"];

function first<T>(...v: T[]): T | undefined { return v.find((x) => x !== undefined && x !== null && x !== ""); }

/** Pull the newest tracking event out of whatever shape Stallion returns. */
export function lastEvent(s: any): { text: string | null; at: string | null } {
  const lists = [s?.tracking_events, s?.events, s?.tracking?.events, s?.tracking_details, s?.history].filter(Array.isArray) as any[][];
  const ev = lists.flat().map((e) => ({
    text: first(e?.description, e?.message, e?.status_description, e?.status, e?.event) ?? null,
    at: first(e?.datetime, e?.date, e?.created_at, e?.timestamp, e?.time) ?? null,
  })).filter((e) => e.text);
  ev.sort((a, b) => (a.at && b.at ? new Date(b.at).getTime() - new Date(a.at).getTime() : 0));
  return ev[0] ?? { text: null, at: null };
}

export async function run(args: string[]) {
  const dry = args.includes("--dry");
  const onlyIdx = args.indexOf("--only");
  const only = onlyIdx >= 0 ? (args[onlyIdx + 1] ?? "").split(",").map((x) => x.trim()).filter(Boolean) : null;
  if (!stallionConfigured()) { console.log("label_watch: STALLION_API_TOKEN not set"); return; }
  const rows = (await db().query(`
    WITH c AS (
      SELECT l.stallion_shipment_id, l.tracking_number, l.bb_order_id, l.created_at
      FROM finance.shipping_labels l
      WHERE NOT l.is_return AND l.tracking_number IS NOT NULL AND l.created_at > now() - interval '14 days'
        AND coalesce(l.raw->>'status', '') NOT IN ('incomplete', 'voided')
      UNION
      SELECT r.stallion_shipment_id, r.tracking_number, r.order_id, r.updated_at
      FROM finance.ship_requests r
      WHERE r.stallion_shipment_id IS NOT NULL AND r.tracking_number IS NOT NULL
        AND r.status IN ('label_bought', 'shipped') AND r.updated_at > now() - interval '14 days')
    SELECT DISTINCT ON (c.stallion_shipment_id) c.*, t.status AS prev_status, t.first_moved_at, t.checked_at
    FROM c LEFT JOIN finance.label_tracking t USING (stallion_shipment_id)
    WHERE coalesce(t.status, '') NOT IN (${FINAL.map((s) => `'${s}'`).join(",")})
      AND ($1::text[] IS NULL OR c.tracking_number = ANY($1::text[]))
    ORDER BY c.stallion_shipment_id, c.created_at`, [only])).rows
    .sort((a: any, b: any) => (a.checked_at ? new Date(a.checked_at).getTime() : 0) - (b.checked_at ? new Date(b.checked_at).getTime() : 0))
    .slice(0, MAX_PER_RUN);

  let checked = 0, moved = 0, delivered = 0, failed = 0;
  for (const r of rows) {
    try {
      const body = await stallionGet(`/shipments/${r.stallion_shipment_id}`);
      const s = body?.data?.data ?? body?.data ?? body ?? {};
      const status = String(first(s.status, s.shipment_status) ?? "unknown").toLowerCase();
      const ev = lastEvent(s);
      const carrier = first(s.carrier, s.postage_type, s.rate?.carrier, s.service) ?? null;
      const isMoved = !["ready", "processing", "unknown", "voided", "cancelled", "canceled"].includes(status);
      if (isMoved && !r.first_moved_at) moved++;
      if (status === "delivered") delivered++;
      checked++;
      if (dry) { console.log(`label_watch dry ${r.tracking_number}: ${status} ${ev.text ?? ""}`); continue; }
      await db().query(`
        INSERT INTO finance.label_tracking (stallion_shipment_id, tracking_number, bb_order_id, carrier, status, last_event, last_event_at,
          first_moved_at, delivered_at, label_created_at, checked_at, raw)
        VALUES ($1::varchar,$2::varchar,$3::varchar,$4::varchar,$5::varchar,$6::text,$7::timestamptz, CASE WHEN $8::boolean THEN now() END, CASE WHEN $5::varchar='delivered' THEN coalesce($7::timestamptz, now()) END, $9::timestamptz, now(), $10::jsonb)
        ON CONFLICT (stallion_shipment_id) DO UPDATE SET
          tracking_number = EXCLUDED.tracking_number, bb_order_id = coalesce(EXCLUDED.bb_order_id, finance.label_tracking.bb_order_id),
          carrier = coalesce(EXCLUDED.carrier, finance.label_tracking.carrier), status = EXCLUDED.status,
          last_event = coalesce(EXCLUDED.last_event, finance.label_tracking.last_event),
          last_event_at = coalesce(EXCLUDED.last_event_at, finance.label_tracking.last_event_at),
          first_moved_at = coalesce(finance.label_tracking.first_moved_at, EXCLUDED.first_moved_at),
          delivered_at = coalesce(finance.label_tracking.delivered_at, EXCLUDED.delivered_at),
          checked_at = now(), raw = EXCLUDED.raw`,
        [r.stallion_shipment_id, r.tracking_number, r.bb_order_id, carrier, status, ev.text, ev.at, isMoved, r.created_at,
         JSON.stringify({ status: s.status, keys: Object.keys(s).slice(0, 60) })]);
    } catch (e: any) {
      failed++;
      console.error(`label_watch ${r.tracking_number}: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }
  const msg = `checked ${checked}/${rows.length}, newly moving ${moved}, delivered ${delivered}, errors ${failed}`;
  console.log(`label_watch: ${msg}`);
  if (!dry) {
    await setCursor("label_watch", msg, failed ? `${failed} lookups failed` : null);
  }
}
