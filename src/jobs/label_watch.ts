// label_watch (hourly) — Davinder 2026-12-01: confirm every label we bought was actually dropped off / scanned.
// Polls Stallion GET /shipments/{id} for outbound labels from the last 14 days that are not delivered yet and
// records the carrier status in finance.label_tracking. finance.v_dropoff_missing lists labels still 'ready'
// (Stallion never received the parcel) 24h+ after purchase; v_at_stallion_not_scanned = Stallion has it ('processing')
// but the carrier hasn't scanned it yet. Read-only on Stallion; safe to re-run.
// On demand: app_settings 'label_watch_now' = true | ["SE...","SW..."] (picked up by ship_queue within a minute).
// 2026-12-04 (Davinder: "properly fix so more accurate info"): /shipments/{id} has no scan history, so the status lagged and
// last_event was always empty. Each label now also reads GET /tracking/{tracking_number}; the scans set dropped_off_at,
// carrier_scan_at and delivered_at (real event times) and decide the status (see lib/tracking.ts). Migration 032.
import { db, setCursor } from "../db.js";
import { stallionConfigured, stallionGet } from "../lib/stallion.js";
import { deriveStatus, parseTracking, SCAN_RULES, type TrackEvent, type TrackSummary } from "../lib/tracking.js";
import { fetchIntelcom, intelcomEnabled, isIntelcom } from "../lib/intelcom.js";

const MAX_PER_RUN = Number(process.env.LABEL_WATCH_MAX ?? 600);
const FINAL = ["delivered", "voided", "cancelled", "canceled", "returned"];

function first<T>(...v: T[]): T | undefined { return v.find((x) => x !== undefined && x !== null && x !== ""); }

/** Pull the newest tracking event out of whatever shape Stallion returns. */
export function lastEvent(s: any): { text: string | null; at: string | null } {
  const lists = [s?.tracking_events, s?.events, s?.tracking?.events, s?.tracking_details, s?.history].filter(Array.isArray) as any[][];
  const ev = lists.flat().map((e) => ({
    text: first(e?.description, e?.message, e?.status_description, e?.status, e?.event) ?? null,
    at: first(e?.occurred_at, e?.datetime, e?.date, e?.created_at, e?.timestamp, e?.time) ?? null,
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
    SELECT DISTINCT ON (c.stallion_shipment_id) c.*, t.status AS prev_status, t.first_moved_at, t.checked_at, t.raw->>'intelcom_at' AS icom_at
    FROM c LEFT JOIN finance.label_tracking t USING (stallion_shipment_id)
    WHERE (coalesce(t.status, '') NOT IN (${FINAL.map((s) => `'${s}'`).join(",")})
           OR (t.status = 'delivered' AND coalesce(t.raw->>'scan_rules', '') <> '${SCAN_RULES}'))   -- once per rules version: real times
      AND ($1::text[] IS NULL OR c.tracking_number = ANY($1::text[]))
    ORDER BY c.stallion_shipment_id, c.created_at`, [only])).rows
    .sort((a: any, b: any) => (a.checked_at ? new Date(a.checked_at).getTime() : 0) - (b.checked_at ? new Date(b.checked_at).getTime() : 0))
    .slice(0, MAX_PER_RUN);

  let checked = 0, moved = 0, delivered = 0, failed = 0, trackFailed = 0, icomRead = 0, icomFailed = 0, icomSkipped = 0;
  // Live 2026-12-09: intelcom.ca answered 7 calls in a row, then refused the next 306. Space calls out, and stop asking
  // for the rest of the run after 3 refusals in a row (Stallion's view still updates).
  // Live again 07:44 UTC: Cloudflare 429 after 5 calls even 1.5 s apart, so Intelcom gets a small budget per run, spent on
  // the labels where it matters: Stallion says "at hub" (processing) first, then in transit, then labels 12h+ still 'ready';
  // never brand-new labels (Intelcom only has "Data received"). Least recently read first, so every label gets its turn.
  const icomGap = Number(process.env.INTELCOM_GAP_MS ?? 12000);
  const icomMax = Number(process.env.INTELCOM_MAX_PER_RUN ?? 20);
  const rank: Record<string, number> = { processing: 0, in_transit: 1, ready: 2 };
  const icomPick = new Set(rows
    .filter((r: any) => r.prev_status !== "delivered" && isIntelcom(r.tracking_number, null)
      && Date.now() - new Date(r.created_at).getTime() > 12 * 3600e3)
    .sort((a: any, b: any) => (rank[a.prev_status] ?? 3) - (rank[b.prev_status] ?? 3)
      || (a.icom_at ? new Date(a.icom_at).getTime() : 0) - (b.icom_at ? new Date(b.icom_at).getTime() : 0))
    .slice(0, icomMax).map((r: any) => r.tracking_number));
  let icomStreak = 0, icomOff = false, icomErr: string | null = null, icomLast = 0;
  for (const r of rows) {
    try {
      const body = await stallionGet(`/shipments/${r.stallion_shipment_id}`);
      const s = body?.data?.data ?? body?.data ?? body ?? {};
      if (s.ship_code && !dry) await db().query(`UPDATE finance.shipping_labels SET ship_code=$2 WHERE stallion_shipment_id::text=$1 AND ship_code IS DISTINCT FROM $2`, [String(r.stallion_shipment_id), String(s.ship_code)]).catch(() => {});
      const shipStatus = String(first(s.status, s.shipment_status) ?? "unknown").toLowerCase();
      const carrierName = first(s.carrier, s.postage_type, s.rate?.carrier, s.service) ?? null;
      // 2026-12-09 (Davinder): Stallion's /tracking trails Intelcom's own site, so Intelcom labels also read intelcom.ca.
      let icom: TrackEvent[] = [];
      // Delivered labels (re-read once per SCAN_RULES version) don't need Intelcom: Stallion already has the delivery.
      let icomAt: string | null = r.icom_at ?? null;
      if (intelcomEnabled() && icomPick.has(r.tracking_number)) {
        if (icomOff) icomSkipped++;
        else {
          const wait = icomLast + icomGap - Date.now();
          if (wait > 0) await new Promise((res) => setTimeout(res, wait));
          icomLast = Date.now();
          try {
            const ic = await fetchIntelcom(r.tracking_number);
            if (ic) { icom = ic.events; icomRead++; }
            icomAt = new Date().toISOString();
            icomStreak = 0;
          } catch (e: any) {
            icomFailed++; icomStreak++;
            icomErr ??= String(e?.message ?? e).slice(0, 120);
            console.error(`label_watch intelcom ${r.tracking_number}: ${String(e?.message ?? e).slice(0, 200)}`);
            if (icomStreak >= 3) icomOff = true;
          }
        }
      }
      let tr: TrackSummary | null = null;
      try {
        tr = parseTracking(await stallionGet(`/tracking/${encodeURIComponent(r.tracking_number)}`), icom);
      } catch (e: any) {
        trackFailed++;   // no scans yet can 404; keep the shipment status
        if (!/ 404:/.test(String(e?.message))) console.error(`label_watch tracking ${r.tracking_number}: ${String(e?.message ?? e).slice(0, 200)}`);
        if (icom.length) tr = parseTracking({}, icom);   // Intelcom alone still tells us where it is
      }
      const status = deriveStatus(shipStatus, tr);
      const lastText = tr?.last ? (tr.last.description ?? tr.last.status ?? "") : "";
      const ev = tr?.last
        ? { text: tr.last.location && !lastText.includes(tr.last.location) ? `${lastText} — ${tr.last.location}` : lastText, at: tr.last.at }
        : lastEvent(s);
      const carrier = carrierName;
      const isMoved = !["ready", "processing", "unknown", "voided", "cancelled", "canceled"].includes(status);
      if (isMoved && !r.first_moved_at) moved++;
      if (status === "delivered") delivered++;
      checked++;
      if (dry) { console.log(`label_watch dry ${r.tracking_number}: shipment=${shipStatus} tracking=${tr?.trackingStatus ?? "-"} -> ${status} | dropped ${tr?.droppedOffAt ?? "-"} carrier ${tr?.carrierScanAt ?? "-"} | ${ev.text ?? ""}\n  ${JSON.stringify(tr?.events ?? []).slice(0, 1500)}`); continue; }
      await db().query(`
        INSERT INTO finance.label_tracking (stallion_shipment_id, tracking_number, bb_order_id, carrier, status, last_event, last_event_at,
          first_moved_at, delivered_at, label_created_at, checked_at, raw,
          stallion_status, tracking_status, dropped_off_at, carrier_scan_at, events, tracking_checked_at)
        VALUES ($1::varchar,$2::varchar,$3::varchar,$4::varchar,$5::varchar,$6::text,$7::timestamptz,
          CASE WHEN $8::boolean THEN coalesce($14::timestamptz, now()) END,
          CASE WHEN $5::varchar='delivered' THEN coalesce($15::timestamptz, $7::timestamptz, now()) END, $9::timestamptz, now(), $10::jsonb,
          $11::varchar, $12::varchar, $13::timestamptz, $14::timestamptz, $16::jsonb, CASE WHEN $17::boolean THEN now() END)
        ON CONFLICT (stallion_shipment_id) DO UPDATE SET
          tracking_number = EXCLUDED.tracking_number, bb_order_id = coalesce(EXCLUDED.bb_order_id, finance.label_tracking.bb_order_id),
          carrier = coalesce(EXCLUDED.carrier, finance.label_tracking.carrier), status = EXCLUDED.status,
          last_event = coalesce(EXCLUDED.last_event, finance.label_tracking.last_event),
          last_event_at = coalesce(EXCLUDED.last_event_at, finance.label_tracking.last_event_at),
          -- real scan times beat "when we first noticed"
          -- with scans, the scans decide (and correct earlier guesses); without, keep the first time we noticed
          first_moved_at = CASE WHEN $17::boolean THEN coalesce($14::timestamptz, CASE WHEN $8::boolean THEN coalesce(finance.label_tracking.first_moved_at, now()) END)
                                ELSE coalesce(finance.label_tracking.first_moved_at, EXCLUDED.first_moved_at) END,
          delivered_at = coalesce($15::timestamptz, finance.label_tracking.delivered_at, EXCLUDED.delivered_at),
          stallion_status = EXCLUDED.stallion_status,
          tracking_status = coalesce(EXCLUDED.tracking_status, finance.label_tracking.tracking_status),
          dropped_off_at = CASE WHEN $17::boolean THEN EXCLUDED.dropped_off_at ELSE finance.label_tracking.dropped_off_at END,
          carrier_scan_at = CASE WHEN $17::boolean THEN EXCLUDED.carrier_scan_at ELSE finance.label_tracking.carrier_scan_at END,
          events = coalesce(EXCLUDED.events, finance.label_tracking.events),
          tracking_checked_at = coalesce(EXCLUDED.tracking_checked_at, finance.label_tracking.tracking_checked_at),
          checked_at = now(), raw = EXCLUDED.raw`,
        [r.stallion_shipment_id, r.tracking_number, r.bb_order_id, carrier, status, ev.text || null, ev.at, isMoved, r.created_at,
         JSON.stringify({ status: s.status, tracking_status: tr?.trackingStatus ?? null, scan_rules: tr ? SCAN_RULES : null, intelcom_events: icom.length, intelcom_at: icomAt, keys: Object.keys(s).slice(0, 60) }),
         shipStatus, tr?.trackingStatus ?? null, tr?.droppedOffAt ?? null, tr?.carrierScanAt ?? null, tr?.deliveredAt ?? null,
         tr ? JSON.stringify(tr.events.slice(0, 40)) : null, !!tr]);
    } catch (e: any) {
      failed++;
      console.error(`label_watch ${r.tracking_number}: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }
  const msg = `checked ${checked}/${rows.length}, newly moving ${moved}, delivered ${delivered}, errors ${failed}, no tracking ${trackFailed}, intelcom read ${icomRead} failed ${icomFailed}${icomOff ? ` (stopped after 3 refusals, skipped ${icomSkipped})` : ""}${icomErr ? `: ${icomErr}` : ""}`;
  console.log(`label_watch: ${msg}`);
  if (!dry) {
    const err = failed ? `${failed} lookups failed`
      : checked && trackFailed === checked ? "every /tracking lookup failed: check the Stallion API token has the tracking:read scope" : null;
    await setCursor("label_watch", msg, err);
  }
}
