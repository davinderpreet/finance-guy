// ULINE order-confirmation email parser (body has the full line table; no PDF needed).
export interface UlineLine { qty: number; uom: string; item_no: string; description: string; unit_price: number; ext_price: number }
export interface UlineOrder { order_no: string; order_date: string; lines: UlineLine[]; subtotal: number | null; tax: number | null; total: number | null }

const n = (s: string) => Number(s.replace(/,/g, ""));
const SEP = String.raw`[\s|]+`;
const LINE = new RegExp(
  String.raw`(?:^|[\s|])(\d[\d,]*)${SEP}([A-Z]{2})${SEP}([A-Z]-\d+[A-Z]*)${SEP}(.+?)${SEP}(\d*\.\d{2})${SEP}([\d,]*\.\d{2})(?=[\s|])`, "g");

export function parseUlineOrder(text: string): UlineOrder | null {
  const order_no = text.match(/ORDER\s*#\s*(\d{6,})/i)?.[1];
  if (!order_no) return null;
  const dm = text.match(/ORDER DATE[\s\S]{0,200}?(\d{2})\/(\d{2})\/(\d{2})/i);
  if (!dm) return null;
  const [, mo, dd, yy] = dm as unknown as string[];
  const order_date = `20${yy}-${mo}-${dd}`;
  const lines: UlineLine[] = [];
  for (const mm of text.matchAll(LINE)) {
    const m = Array.from(mm, (x) => x ?? "");
    const l: UlineLine = { qty: n(m[1]!), uom: m[2]!, item_no: m[3]!, description: m[4]!.trim().replace(/\s+/g, " "), unit_price: n(m[5]!), ext_price: n(m[6]!) };
    if (l.ext_price > 0) lines.push(l);                     // skip free gifts
  }
  const money = (label: string) => { const m = text.match(new RegExp(label + String.raw`[\s|]*([\d,]*\.\d{2})`, "i")); return m?.[1] ? n(m[1]) : null; };
  return { order_no, order_date, lines, subtotal: money("SUB-TOTAL"), tax: money("SALES TAX"), total: money("(?<!SUB-)TOTAL") };
}
