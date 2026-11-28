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
  cost: number | null;          // label price charged (pre-tax if Stallion separates tax)
  tax: number | null;
  is_return: boolean;
  order_ref: string | null;     // store/order reference on the shipment, if any
  to_name: string | null;
  to_postal: string | null;
  status: string | null;
}

export function mapShipment(s: any): Label {
  const rate = s.rate ?? s.selected_rate ?? s.postage ?? {};
  const to = s.to_address ?? s.recipient ?? s.to ?? {};
  return {
    shipment_id: String(first(s.id, s.shipment_id, s.uuid)),
    tracking: first(s.tracking_code, s.tracking_number, s.tracking, s.label?.tracking_code) ?? null,
    created_at: first(s.created_at, s.label_created_at, s.purchased_at, s.date) ?? null,
    // Pre-tax label price (GST/HST on labels is recoverable); fall back to totals only if no pre-tax figure exists.
    cost: num(first(rate.rate, s.rate_amount, s.postage_cost, s.cost, s.price, rate.total, s.total)),
    tax: num(first(rate.tax, s.tax)),
    is_return: !!first(s.is_return, s.return, s.type === "return" ? true : undefined, /return/i.test(String(s.shipment_type ?? s.type ?? "")) ? true : undefined),
    order_ref: first(s.order_id, s.order_number, s.store_order_id, s.reference, s.ref, s.order?.order_number) ?? null,
    to_name: first(to.name, to.full_name) ?? null,
    to_postal: first(to.postal_code, to.zip, to.postal) ?? null,
    status: first(s.status, s.state) ?? null,
  };
}

export interface BillingTxn { id: string; shipment_id: string | null; amount: number | null; type: string; created_at: string | null; reason: string | null }
export function mapTransaction(t: any): BillingTxn {
  return {
    id: String(first(t.id, t.transaction_id, t.uuid)),
    shipment_id: first(t.shipment_id, t.shipment?.id, t.reference_id) ?? null,
    amount: num(first(t.amount, t.total, t.value)),
    type: String(first(t.type, t.category, t.transaction_type, t.kind, "")).toLowerCase(),
    created_at: first(t.created_at, t.date) ?? null,
    reason: first(t.adjustment?.reason, t.reason, t.description, t.memo) ?? null,
  };
}
