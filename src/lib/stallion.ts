// Stallion Express API v5 client. Auth: Authorization: Bearer <token>. Lists: ?page=&per_page= (max 100),
// responses { data, meta, links }. Field names are read tolerantly (verified with --probe on real data).
const BASE = (process.env.STALLION_BASE_URL ?? "https://ship.stallion.ca/api/v5").replace(/\/+$/, "");

export function stallionConfigured() { return !!process.env.STALLION_API_TOKEN?.trim(); }

export async function stallionGet(path: string, params: Record<string, string | number> = {}): Promise<any> {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${BASE}${path}${qs.size ? `?${qs}` : ""}`, {
      headers: { Authorization: `Bearer ${process.env.STALLION_API_TOKEN!.trim()}`, Accept: "application/json" },
      signal: AbortSignal.timeout(60_000),
    });
    if ((res.status === 429 || res.status >= 500) && attempt <= 5) {
      const wait = Math.min(Number(res.headers.get("retry-after") ?? 5 * attempt), 60) * 1000;
      console.log(`stallion ${path} ${res.status}, retry in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`Stallion ${path} ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  }
}

/** POST/PUT to Stallion with an Idempotency-Key (safe to retry: the same key never buys twice). */
export async function stallionSend(method: "POST" | "PUT", path: string, body: unknown, idempotencyKey?: string): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${process.env.STALLION_API_TOKEN!.trim()}`, Accept: "application/json", "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(90_000),
    });
    if ((res.status === 429 || res.status >= 500) && attempt <= 3 && idempotencyKey) {
      await new Promise((r) => setTimeout(r, Math.min(Number(res.headers.get("retry-after") ?? 5 * attempt), 60) * 1000));
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`Stallion ${method} ${path} ${res.status}: ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : {};
  }
}

/** Pages through a list endpoint (newest first as returned) until stop() says so. */
export async function* stallionList(path: string, extra: Record<string, string | number> = {}, maxPages = 2000): AsyncGenerator<any> {
  for (let page = 1; page <= maxPages; page++) {
    const r = await stallionGet(path, { ...extra, page, per_page: 100 });
    const rows: any[] = Array.isArray(r) ? r : r.data ?? r.shipments ?? r.transactions ?? [];
    for (const row of rows) yield row;
    const last = r.meta?.last_page ?? r.meta?.total_pages;
    if (!rows.length || rows.length < 100 || (last && page >= last)) break;
  }
}

// ---- tolerant field access -------------------------------------------------------------------
const num = (v: any) => (v == null || v === "" ? null : Number(typeof v === "object" ? v.amount ?? v.value : v));
const first = (...vals: any[]) => vals.find((v) => v != null && v !== "");

export interface Label {
  shipment_id: string;
  tracking: string | null;
  created_at: string | null;
  cost: number | null;          // pre-tax amount paid (total_paid - tax): postage + insurance/add-ons. HST/GST is recoverable.
  tax: number | null;
  total_paid: number | null;
  is_return: boolean;
  order_ref: string | null;     // Best Buy order id Stallion stores on the shipment (e.g. 269185030-A)
  to_name: string | null;
  to_postal: string | null;
  status: string | null;
  ship_code: string | null;   // Stallion's short code (e.g. 261102E05F) used in claim / postage / ops emails
}

// Verified against real v5 data (Nov 2026):
// shipment: { id, tracking_code, order_id, to_address{name,postal_code}, is_return, rate (postage only), tax, total_paid, status, created_at }
export function mapShipment(s: any): Label {
  const to = s.to_address ?? {};
  const total = num(s.total_paid), tax = num(s.tax);
  return {
    shipment_id: String(first(s.id, s.shipment_id)),
    tracking: first(s.tracking_code, s.tracking_number) ?? null,
    created_at: first(s.created_at) ?? null,
    cost: total != null ? Math.round((total - (tax ?? 0)) * 100) / 100 : num(typeof s.rate === "object" ? s.rate?.rate : s.rate),
    tax, total_paid: total,
    is_return: !!s.is_return,
    order_ref: first(s.order_id, s.display_order_id) ?? null,
    to_name: first(to.name) ?? null,
    to_postal: first(to.postal_code) ?? null,
    status: first(s.status) ?? null,
    ship_code: first(s.ship_code) ?? null,
  };
}

// billing transaction: { id, description, action: add|subtract, total, subtotal, tax, gst/hst/pst/qst, category, type, shipment_id, adjustment, created_at }
export interface BillingTxn {
  id: string; shipment_id: string | null; type: string; category: string; action: string;
  subtotal: number; tax: number; total: number; nonrecoverable_tax: number; created_at: string | null; reason: string | null;
}
export function mapTransaction(t: any): BillingTxn {
  return {
    id: String(t.id),
    shipment_id: t.shipment_id != null ? String(t.shipment_id) : null,
    type: String(t.type ?? "").toLowerCase(),
    category: String(t.category ?? "").toLowerCase(),
    action: String(t.action ?? "").toLowerCase(),
    subtotal: num(t.subtotal) ?? num(t.total) ?? 0,
    tax: num(t.tax) ?? 0,
    total: num(t.total) ?? 0,
    nonrecoverable_tax: (num(t.pst) ?? 0) + (num(t.qst) ?? 0),
    created_at: t.created_at ?? null,
    reason: first(t.adjustment?.reason, t.description) ?? null,
  };
}
