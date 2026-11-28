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

export type EmailKind = "order" | "refund" | "return_request" | "shipped" | "payment_declined" | "other";
export function classify(from: string, subject: string): EmailKind {
  const f = from.toLowerCase(), s = subject.toLowerCase();
  if (f.includes("auto-confirm@amazon.ca") && (s.startsWith("ordered") || s.startsWith("your amazon.ca order"))) return "order";
  if (f.includes("return@amazon.ca") && (s.includes("refund"))) return "refund";
  if (f.includes("payments-messages@amazon.ca") && s.startsWith("refund on order")) return "refund";
  if (s.startsWith("return requested")) return "return_request";
  if (f.includes("shipment-tracking@amazon.ca") && s.startsWith("shipped")) return "shipped";
  if (f.includes("payments-update@amazon.ca")) return "payment_declined";
  return "other";
}
