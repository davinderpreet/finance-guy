// Mirakl seller API (Best Buy Canada). OR11 = GET /api/orders (paginated).
const AMAZON_ORDER_RE = /\b\d{3}-\d{7}-\d{7}\b/g;

export interface MiraklRefund {
  id: string | number;
  amount?: number;                    // refunded item amount
  shipping_amount?: number;
  commission_total_amount?: number;   // commission given back
  commission_amount?: number;
  created_date?: string;
  reason_code?: string;
  state?: string;
}

export interface MiraklOrderLine {
  order_line_id: string;
  offer_sku?: string;
  product_title?: string;
  quantity?: number;
  price?: number;
  total_price?: number;
  total_commission?: number;
  shipping_price?: number;
  order_line_state?: string;
  refunds?: MiraklRefund[] | null;
}

export interface MiraklOrder {
  order_id: string;
  order_state: string;
  created_date: string;
  last_updated_date?: string;
  shipping_tracking?: string | null;
  shipping_company?: string | null;
  shipping_carrier_code?: string | null;
  references?: { order_reference_for_seller?: string | null; order_reference_for_customer?: string | null } | null;
  order_lines: MiraklOrderLine[];
}

export function miraklConfig() {
  const base = process.env.MIRAKL_BASE_URL;    // e.g. https://marketplace.bestbuy.ca
  const key = process.env.MIRAKL_API_KEY;
  if (!base || !key) throw new Error("MIRAKL_BASE_URL / MIRAKL_API_KEY not set");
  return { base: base.replace(/\/+$/, "").replace(/\/api$/, ""), key };
}

export async function miraklGet(path: string, params: Record<string, string | number>): Promise<any> {
  const { base, key } = miraklConfig();
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  for (let attempt = 1; ; attempt++) {
    const t0 = Date.now();
    let res: Response;
    try {
      res = await fetch(`${base}/api${path}?${qs}`, {
        headers: { Authorization: key, Accept: "application/json" },
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e: any) {
      console.log(`mirakl GET ${path} attempt ${attempt} network error: ${e?.message ?? e}`);
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 5_000));
      continue;
    }
    console.log(`mirakl GET ${path} ${qs.get("order_ids") ? `order_ids(${qs.get("order_ids")!.split(",").length})` : "offset=" + (qs.get("offset") ?? 0)} -> ${res.status} in ${Date.now() - t0}ms`);
    if (res.status === 429 && attempt <= 5) {
      const wait = Math.min(Number(res.headers.get("retry-after") ?? 10), 120) * 1000;
      console.log(`mirakl rate-limited, waiting ${wait / 1000}s (attempt ${attempt}/5)`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`Mirakl ${path} ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  }
}

/** PUT/POST to Mirakl (OR23 tracking, OR24 ship). Returns parsed JSON or {} for 204. */
export async function miraklSend(method: "PUT" | "POST", path: string, body?: unknown): Promise<any> {
  const { base, key } = miraklConfig();
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: key, Accept: "application/json", "Content-Type": "application/json" },
    body: body === undefined ? "" : JSON.stringify(body),   // OR24 requires Content-Length: 0
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  console.log(`mirakl ${method} ${path} -> ${res.status}`);
  if (!res.ok) throw new Error(`Mirakl ${method} ${path} ${res.status}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

/** Yields orders updated in [from, to), 100 per page. */
export async function* listOrdersUpdated(from: string, to?: string): AsyncGenerator<MiraklOrder> {
  let offset = 0;
  for (;;) {
    const params: Record<string, string | number> = { start_update_date: from, max: 100, offset, sort: "dateCreated", order: "asc" };
    if (to) params.end_update_date = to;
    const page = await miraklGet("/orders", params);
    const orders: MiraklOrder[] = page.orders ?? [];
    for (const o of orders) yield o;
    offset += orders.length;
    if (orders.length < 100 || offset >= (page.total_count ?? 0)) break;
  }
}

export async function getOrders(orderIds: string[]): Promise<MiraklOrder[]> {
  const out: MiraklOrder[] = [];
  for (let i = 0; i < orderIds.length; i += 100) {
    const page = await miraklGet("/orders", { order_ids: orderIds.slice(i, i + 100).join(","), max: 100 });
    out.push(...(page.orders ?? []));
  }
  return out;
}

/** Amazon order numbers typed into the seller reference (one field may hold several). */
export function extractAmazonOrderIds(o: MiraklOrder): string[] {
  const ref = o.references?.order_reference_for_seller ?? "";
  return [...new Set(ref.match(AMAZON_ORDER_RE) ?? [])];
}
