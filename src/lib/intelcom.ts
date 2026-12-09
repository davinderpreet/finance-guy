// Intelcom's own tracking (Davinder 2026-12-09): Stallion's GET /tracking trails Intelcom by a day or more.
// 269383014-A showed "Received at Mississauga" (Stallion hub) in our data while intelcom.ca already showed it moving.
// intelcom.ca's track page reads a public JSON endpoint (no auth): GET https://intelcom.ca/cfworker/v3/tracking/{id}/
// Shape (seen via github.com/michaelsanford/IntelcomTracker): { success, data: { code, result: { tracking_id, eta,
// public_eta: {from,to}, last_status, status_list: [{ timestamp, statusCode, label, labels: { en: { shortLabel, longLabel } },
// package_location: { address: { city, state_province, timezone } }, isDelivered }] } } }
// Read-only, best effort: any failure returns null and label_watch keeps Stallion's view.
import type { TrackEvent } from "./tracking.js";

const BASE = process.env.INTELCOM_TRACKING_URL ?? "https://intelcom.ca/cfworker/v3/tracking";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0";

export const intelcomEnabled = () => (process.env.INTELCOM_TRACKING ?? "true") !== "false";

/** Intelcom labels bought through Stallion start with "SE" (e.g. SE261206F9X5); also trust the carrier name. */
export function isIntelcom(trackingNumber: string | null | undefined, carrier?: string | null): boolean {
  return /intelcom/i.test(String(carrier ?? "")) || /^SE[0-9A-Z]{8,}$/i.test(String(trackingNumber ?? ""));
}

function toIso(ts: any): string | null {
  if (ts === null || ts === undefined || ts === "") return null;
  if (typeof ts === "number" || /^\d+$/.test(String(ts))) {
    const n = Number(ts);
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();   // seconds or ms
  }
  const d = new Date(String(ts));
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export interface IntelcomTrack { events: TrackEvent[]; eta: string | null; }

/** Turn Intelcom's JSON into TrackEvents (source 'intelcom' = carrier scans, never Stallion's). */
export function parseIntelcom(body: any): IntelcomTrack | null {
  const r = body?.data?.result ?? body?.result ?? null;
  if (!r) return null;
  const list = Array.isArray(r.status_list) ? r.status_list : [];
  const events: TrackEvent[] = list.map((e: any) => {
    const en = e?.labels?.en ?? {};
    const a = e?.package_location?.address ?? {};
    return {
      status: e?.isDelivered ? "delivered" : (e?.statusCode != null ? `intelcom_${e.statusCode}` : null),
      description: en.longLabel || en.shortLabel || e?.label || null,
      location: [a.city, a.state_province].filter(Boolean).join(" ") || null,
      at: toIso(e?.timestamp),
      source: "intelcom" as const,
    };
  }).filter((e: TrackEvent) => e.description || e.status);
  const eta = toIso(r.public_eta?.to ?? r.eta);
  return { events, eta };
}

export async function fetchIntelcom(trackingNumber: string, timeoutMs = 15000): Promise<IntelcomTrack | null> {
  const res = await fetch(`${BASE}/${encodeURIComponent(trackingNumber)}/`, {
    headers: { "User-Agent": UA, Accept: "application/json", Referer: "https://intelcom.ca/en/track-your-package/" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`intelcom ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return parseIntelcom(await res.json());
}
