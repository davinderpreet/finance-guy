// Parsers for Amazon.ca personal-account emails (verified against real messages, Nov 2026).
const ORDER_ID = /\d{3}-\d{7}-\d{7}/;

const PROVINCES: Record<string, string> = {
  ontario: "ON", quebec: "QC", "québec": "QC", "british columbia": "BC", "colombie-britannique": "BC",
  alberta: "AB", saskatchewan: "SK", manitoba: "MB", "nova scotia": "NS", "nouvelle-écosse": "NS",
  "new brunswick": "NB", "nouveau-brunswick": "NB", "newfoundland and labrador": "NL", "terre-neuve-et-labrador": "NL",
  newfoundland: "NL", "prince edward island": "PE", "île-du-prince-édouard": "PE", yukon: "YT",
  "northwest territories": "NT", "territoires du nord-ouest": "NT", nunavut: "NU",
};
export function provinceCode(name: string | null | undefined): string | null {
  if (!name) return null;
  const n = name.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^[a-z]{2}$/i.test(n)) return n.toUpperCase();
  return PROVINCES[n] ?? null;
}

export interface ParsedItem { title: string; quantity: number; unit_price: number }
export interface ParsedOrder {
  amazon_order_id: string;
  ship_to_name: string | null;
  ship_to_city: string | null;
  ship_to_province: string | null;
  ships_to_warehouse: boolean;
  items: ParsedItem[];
  item_subtotal: number;
  total_charged: number | null;
}

const money = (s: string) => Number(s.replace(/[,$\s]/g, ""));
const r2 = (n: number) => Math.round(n * 100) / 100;

/** "Ordered: ..." confirmation from auto-confirm@amazon.ca. One email may hold several orders. */
export function parseOrderEmail(text: string, warehouseName = "LDAS"): ParsedOrder[] {
  const t = text.replace(/\r/g, "").replace(/[ \t]+\n/g, "\n");
  const idx: { id: string; at: number }[] = [];
  const re = /Order\s*#\s*\n?\s*(\d{3}-\d{7}-\d{7})/g;
  for (let m; (m = re.exec(t)); ) idx.push({ id: m[1]!, at: m.index });
  const out: ParsedOrder[] = [];
  idx.forEach((o, k) => {
    const before = t.slice(k === 0 ? 0 : idx[k - 1]!.at, o.at);
    const seg = t.slice(o.at, k + 1 < idx.length ? idx[k + 1]!.at : undefined);

    // Ship-to: last "Name – City, Province" line before the Order # (en dash, em dash or hyphen).
    let ship_to_name: string | null = null, ship_to_city: string | null = null, ship_to_province: string | null = null;
    const lines = before.split("\n").map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i]!.match(/^(.+?)\s+[–—-]\s+(.+?),\s*([^,]+)$/);
      if (m && provinceCode(m[3])) { ship_to_name = m[1]!.trim(); ship_to_city = m[2]!.trim(); ship_to_province = provinceCode(m[3]); break; }
    }

    // Items: "* <title>\n  Quantity: N\n  12.34 CAD"
    const items: ParsedItem[] = [];
    const itemRe = /\*\s+([^\n]+(?:\n(?!\s*Quantity:)[^\n*]+)*)\n\s*Quantity:\s*(\d+)\s*\n\s*([\d.,]+)\s*CAD/g;
    for (let m; (m = itemRe.exec(seg)); ) {
      items.push({ title: m[1]!.replace(/\s+/g, " ").trim(), quantity: Number(m[2]), unit_price: money(m[3]!) });
    }
    const tot = seg.match(/\bTotal\s*\n?\s*([\d.,]+)\s*CAD/);
    const item_subtotal = r2(items.reduce((s, i) => s + i.unit_price * i.quantity, 0));
    out.push({
      amazon_order_id: o.id, ship_to_name, ship_to_city, ship_to_province,
      ships_to_warehouse: !!ship_to_name && ship_to_name.toUpperCase().startsWith(warehouseName.toUpperCase()),
      items, item_subtotal, total_charged: tot ? money(tot[1]!) : null,
    });
  });
  return out;
}

/** Older confirmation (Mar–Jun 2026): subject 'Your Amazon.ca order of "<title>..."'. No item lines:
 *  Order #, PO# (= the Best Buy order id the team typed), ship-to block (name / City, Province), Order Total CDN$. */
export interface LegacyOrder extends ParsedOrder { po: string | null; title: string | null }
export function parseLegacyOrderEmail(text: string, subject: string, warehouseName = "LDAS"): LegacyOrder | null {
  const t = text.replace(/\r/g, "");
  const id = t.match(/Order\s*#\s*(\d{3}-\d{7}-\d{7})/)?.[1];
  const total = t.match(/Order Total:\s*(?:CDN|CAD)?\$?\s*([\d.,]+)/i)?.[1];
  if (!id || !total) return null;
  const po = t.match(/PO#\s*(\S+)/)?.[1] ?? null;
  const block = t.match(/will be sent to:\s*\n\s*([^\n]+)\n\s*([^\n,]+),\s*([^\n]+)\n/i);
  const ship_to_name = block?.[1]?.trim() ?? null, ship_to_city = block?.[2]?.trim() ?? null;
  const ship_to_province = provinceCode(block?.[3]);
  const title = subject.match(/order of\s*["“](.+?)["”]?$/i)?.[1]?.replace(/\.\.\.$/, "").trim() ?? null;
  return { amazon_order_id: id, po, title, ship_to_name, ship_to_city, ship_to_province,
    ships_to_warehouse: !!ship_to_name && ship_to_name.toUpperCase().startsWith(warehouseName.toUpperCase()),
    items: [], item_subtotal: 0, total_charged: money(total) };
}

export interface ParsedRefund { amazon_order_id: string; total_refund: number }
/** "Refund issued for ..." / "Your refund for ..." from return@amazon.ca. Amounts include tax. */
export function parseRefundEmail(text: string): ParsedRefund | null {
  const id = text.match(/Order\s*#\s*(\d{3}-\d{7}-\d{7})/)?.[1] ?? text.match(ORDER_ID)?.[0];
  const amt = text.match(/Total refund\*?\s*\$?\s*([\d.,]+)/i) ?? text.match(/Refund (?:sub)?total\*?\s*\$?\s*([\d.,]+)/i)
    // payments-messages@amazon.ca: "processed your refund in the amount of CDN$ 316.72 for your Order 702-..."
    ?? text.match(/refund in the amount of\s*(?:CDN|CAD)?\s*\$\s*([\d.,]+)/i);
  if (!id || !amt) return null;
  return { amazon_order_id: id, total_refund: money(amt[1]!) };
}

export type EmailKind = "order" | "refund" | "return_request" | "shipped" | "payment_declined"
  | "out_for_delivery" | "delivery_attempted" | "delivery_delayed" | "eta_update" | "ship_delay" | "other";

/** Kinds that only tell us where a parcel is (Davinder 2026-12-09: 7-day delivery rule). Stored in finance.amazon_delivery_events. */
export const DELIVERY_KINDS: EmailKind[] = ["out_for_delivery", "delivery_attempted", "delivery_delayed", "eta_update", "ship_delay", "payment_declined"];
export function classify(from: string, subject: string): EmailKind {
  const f = from.toLowerCase(), s = subject.toLowerCase();
  if (f.includes("auto-confirm@amazon.ca") && (s.startsWith("ordered") || s.startsWith("your amazon.ca order"))) return "order";
  if (f.includes("return@amazon.ca") && (s.includes("refund"))) return "refund";
  if (f.includes("payments-messages@amazon.ca") && s.startsWith("refund on order")) return "refund";
  if (s.startsWith("return requested")) return "return_request";
  if (f.includes("shipment-tracking@amazon.ca") && s.startsWith("shipped")) return "shipped";
  if (f.includes("shipment-tracking@amazon.ca") && s.startsWith("out for delivery")) return "out_for_delivery";
  if (f.includes("order-update@amazon.ca") && s.startsWith("delivery attempted")) return "delivery_attempted";
  if (f.includes("order-update@amazon.ca") && s.startsWith("delivery update")) return "delivery_delayed";
  if (f.includes("no-reply@amazon.ca") && s.startsWith("delivery estimate update")) return "eta_update";
  if (f.includes("no-reply@amazon.ca") && s.startsWith("delay in shipping")) return "ship_delay";
  if (f.includes("payments-update@amazon.ca")) return "payment_declined";
  return "other";
}

// ---- Delivery progress emails (Davinder 2026-12-09) -------------------------------------------------------------
// Amazon.ca sends no "Delivered" email for these orders. What it does send (real bodies, Dec 2026):
//   Out for delivery (shipment-tracking@)      "Your package is out for delivery!" ... "Now arriving today 1:30 p.m. - 3:30 p.m."
//   delivery attempted (order-update@)         "Your delivery was attempted" / "Delivery attempted today at 1:47 p.m."
//   Delivery update (order-update@)            "Your package is delayed" / "Now arriving tomorrow" / "Previously expected 29 November."
//   Delivery estimate update (no-reply@)       "Your Shipment is Delayed" / "Now Arriving Thursday, December 10, 2026"
//   Delay in shipping your order (no-reply@)   "Your Shipment is Delayed" (no date)
//   Payment declined (payments-update@)        "Your order is on hold because your payment was declined"
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Calendar date (YYYY-MM-DD, America/Toronto) of the email. */
export function torontoDate(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** "today" / "tomorrow" / "Thursday" / "Thursday, December 10, 2026" / "10 December" / "December 14 - December 21" -> latest date meant. */
export function parseEtaDate(text: string, sent: Date): string | null {
  const t = text.toLowerCase();
  const base = torontoDate(sent);
  const dated: string[] = [];
  const year = Number(base.slice(0, 4));
  const re = /(?:(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december)|(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2}))(?:,?\s+(\d{4}))?/g;
  for (const m of t.matchAll(re)) {
    const mon = MONTHS.indexOf(m[2] ?? m[3]!), day = Number(m[1] ?? m[4]);
    let y = m[5] ? Number(m[5]) : year;
    let ymd = `${y}-${String(mon + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (!m[5] && ymd < addDays(base, -60)) ymd = `${y + 1}${ymd.slice(4)}`;   // "2 January" sent in December
    dated.push(ymd);
  }
  if (dated.length) return dated.sort().at(-1)!;
  if (/\btoday\b/.test(t)) return base;
  if (/\btomorrow\b/.test(t)) return addDays(base, 1);
  const wd = DAYS.findIndex((d) => new RegExp(`\\b${d}\\b`).test(t));
  if (wd >= 0) {
    const cur = new Date(`${base}T12:00:00Z`).getUTCDay();
    return addDays(base, ((wd - cur + 7) % 7) || 7);
  }
  return null;
}

export interface DeliveryEvent { amazon_order_id: string; kind: EmailKind; eta_text: string | null; eta_date: string | null; detail: string | null }

export function parseDeliveryEmail(kind: EmailKind, text: string, subject: string, sent: Date): DeliveryEvent | null {
  // "Order #\n702-..." first: the Track-package URL can carry a different order id (seen on a 2-item delay email, Nov 2026).
  const id = text.match(/Order #\s*\u200e?\s*(\d{3}-\d{7}-\d{7})/)?.[1] ?? (subject + "\n" + text).match(ORDER_ID)?.[0];
  if (!id) return null;
  const etaLine = text.split(/\r?\n/).map((l) => l.trim())
    .find((l) => /^(now )?arriving\b/i.test(l) || /^delivery attempted\b/i.test(l)) ?? null;
  const prev = text.match(/Previously expected ([^.\n]+)/i)?.[1] ?? null;
  const reason = [...text.matchAll(/(Your order is on hold[^\n]*|Your bank reported[^\n]*)/gi)].map((m) => m[1]!.trim()).join(" ") || null;
  const eta = etaLine && kind !== "delivery_attempted" ? parseEtaDate(etaLine.replace(/^(now )?arriving/i, ""), sent) : null;
  return {
    amazon_order_id: id, kind,
    eta_text: etaLine,
    eta_date: kind === "payment_declined" || kind === "ship_delay" ? null : eta,
    detail: [prev ? `previously expected ${prev}` : null, reason].filter(Boolean).join("; ") || null,
  };
}
