// Stallion tracking (GET /tracking/{tracking_number}, API v5): the real scan history of a parcel.
// Davinder 2026-12-04: GET /shipments/{id} only has the label's lifecycle status (ready / processing / in_transit ...),
// never tracking events, so label_tracking.last_event was always empty and a parcel Stallion had already received
// ("Received at Brampton ON") still looked like it was waiting. This module turns the event list into three
// timestamps: dropped_off_at (first physical scan, Stallion or carrier), carrier_scan_at (first scan by the carrier
// after Stallion hands it over) and delivered_at, plus the status label_tracking reports.
// Response (docs.stallion.ca): { tracking_number, ship_code, carrier, status, events: [{ status, description, location, occurred_at }] }

/** Bump when the scan rules change: label_watch re-reads delivered labels once to recompute their times. */
export const SCAN_RULES = "4";   // 4 (2026-12-09): Intelcom "Data received" (code 0) is info only

export interface TrackEvent {
  status: string | null; description: string | null; location: string | null; at: string | null;
  /** 'intelcom' = read from intelcom.ca directly (always a carrier scan); unset = Stallion's /tracking feed. */
  source?: "intelcom";
}
export interface TrackSummary {
  trackingStatus: string | null;
  events: TrackEvent[];           // newest first
  last: TrackEvent | null;
  droppedOffAt: string | null;    // first physical scan (Stallion received it, or carrier picked it up)
  carrierScanAt: string | null;   // first carrier scan (left Stallion)
  deliveredAt: string | null;
  stage: "ready" | "at_stallion" | "with_carrier" | "delivered";
}

const first = (...v: any[]) => v.find((x) => x !== undefined && x !== null && x !== "");
const lc = (s: any) => String(s ?? "").toLowerCase();

/** Events that only mean "a label exists" — nobody has touched the parcel yet. */
export function isInfoOnly(e: TrackEvent): boolean {
  const st = lc(e.status), d = lc(e.description);
  if (e.source === "intelcom" && st === "delivered") return false;
  // Live 2026-12-09: Intelcom's first event "Data received" (statusCode 0) lands seconds after the label is bought.
  if (e.source === "intelcom" && (st === "intelcom_0" || /^data received$/.test(d))) return true;
  if (["incomplete", "ready", "label_created", "pre_transit", "pre-transit", "created", "information_received", "unknown"].includes(st)) return true;
  // Seen on real data 2026-12-04: Intelcom "Tendered for Delivery" and pt.220 "Unassigned" come BEFORE Stallion receives the parcel.
  return /label (created|printed|generated)|shipment (created|information)|information (received|sent|submitted)|electronic (shipping|notification|information)|pre-?transit|awaiting (item|parcel|package|drop|shipment)|order (created|received)|manifest|tendered for delivery|^unassigned$|(package|parcel|shipment) expected|not yet (received|picked)/.test(d);
}

/** Scans done by Stallion itself (parcel received / processed at a Stallion location), before a carrier has it. */
export function isStallionScan(e: TrackEvent): boolean {
  if (e.source === "intelcom") return false;   // Intelcom's own scans are carrier scans by definition
  const st = lc(e.status), d = lc(e.description);
  if (["processing", "received", "received_at_stallion", "at_stallion"].includes(st)) return true;
  // Real Stallion chain (Dec 2026): "Received at Brampton ON, CA" (drop-off) > "Received at Mississauga ON, CA" (hub) > "Processed" >
  // "In-transit from Mississauga ON, CA"; the carrier then logs "Arrived at Terminal Location" / "Received from Prior Carrier" (Intelcom),
  // "Assigned" / "In Transit" (pt.220), "Shipment picked up by Canada Post". Note "Item processed" is Canada Post, not Stallion.
  return /stallion|^received at |^received$|^parcel received|^package received|^processed( at|$)|^processing|^in-transit from /.test(d);
}

export function isDelivered(e: TrackEvent): boolean {
  const st = lc(e.status), d = lc(e.description);
  if (st === "delivered") return true;
  return /\bdelivered\b/.test(d) && !/out for delivery|attempt|not delivered|undeliver|delivery (failed|exception)|to be delivered|will be delivered/.test(d);
}

/** Same event seen in both feeds (Stallion relays Intelcom scans): keep one, preferring Intelcom's copy. */
function dedupe(events: TrackEvent[]): TrackEvent[] {
  const seen = new Map<string, TrackEvent>();
  for (const e of events) {
    const k = `${e.at ? Math.round(new Date(e.at).getTime() / 60000) : "?"}|${lc(e.description).replace(/\W+/g, "").slice(0, 40)}`;
    if (!seen.has(k) || e.source === "intelcom") seen.set(k, e);
  }
  return [...seen.values()];
}

/** `extra` = events from the carrier's own site (Intelcom), merged with Stallion's feed. */
export function parseTracking(body: any, extra: TrackEvent[] = []): TrackSummary {
  const t = body?.data?.data ?? body?.data ?? body ?? {};
  const lists = [t?.events, t?.tracking_events, t?.tracking?.events, t?.history].filter(Array.isArray) as any[][];
  const events: TrackEvent[] = lists.flat().map((e: any) => ({
    status: first(e?.status, e?.status_code) ?? null,
    description: first(e?.description, e?.message, e?.status_description, e?.event) ?? null,
    location: typeof e?.location === "object" && e?.location
      ? [e.location.city, e.location.province ?? e.location.state, e.location.country].filter(Boolean).join(" ") || null
      : first(e?.location) ?? null,
    at: first(e?.occurred_at, e?.datetime, e?.date, e?.created_at, e?.timestamp, e?.time) ?? null,
  })).filter((e) => e.description || e.status);
  const merged: TrackEvent[] = dedupe([...events.splice(0), ...extra]);
  events.push(...merged);
  const ts = (e: TrackEvent) => (e.at ? new Date(e.at).getTime() : NaN);
  events.sort((a, b) => (isNaN(ts(b)) ? -1 : isNaN(ts(a)) ? 1 : ts(b) - ts(a)));   // newest first, undated last
  const asc = [...events].reverse().filter((e) => e.at);
  const physical = asc.filter((e) => !isInfoOnly(e));
  const carrier = physical.filter((e) => !isStallionScan(e));
  const deliv = asc.find(isDelivered) ?? null;
  const trackingStatus = first(t?.status) ?? null;
  const droppedOffAt = physical[0]?.at ?? null;
  const carrierScanAt = carrier[0]?.at ?? null;
  const deliveredAt = deliv?.at ?? null;
  const stage = deliveredAt || lc(trackingStatus) === "delivered" ? "delivered"
    : carrierScanAt ? "with_carrier"
    : droppedOffAt ? "at_stallion"
    : "ready";
  return { trackingStatus, events, last: events[0] ?? null, droppedOffAt, carrierScanAt, deliveredAt, stage };
}

/**
 * The status label_tracking stores (same words the views and agents already use):
 * ready = label only, nobody scanned it · processing = Stallion has it, carrier hasn't scanned ·
 * in_transit = carrier has it · delivered · voided. Tracking scans win over Stallion's shipment status,
 * which can lag; with no usable tracking we keep the shipment status.
 */
export function deriveStatus(shipmentStatus: string, tr: TrackSummary | null): string {
  const s = lc(shipmentStatus) || "unknown";
  if (["voided", "cancelled", "canceled", "returned"].includes(s)) return s;
  if (!tr) return s;
  if (tr.stage === "delivered" || s === "delivered") return "delivered";
  if (tr.stage === "with_carrier") return "in_transit";
  if (tr.stage === "at_stallion") return s === "in_transit" ? "in_transit" : "processing";
  return s;   // no scans yet: trust Stallion's own status (ready / processing / in_transit)
}
