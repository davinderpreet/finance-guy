// Daily brief renderer (pure, unit-tested). Davinder 2026-11-29: numbers and truth only —
// verified profit is never mixed with unresolved; every unresolved bucket says what the team must do.

export interface DayRow {
  orders: number; revenue: number; verified_orders: number; verified_profit: number;
  unresolved_orders: number; unresolved_profit: number; excluded_orders: number; excluded_revenue: number;
}
export interface Loser { order_id: string; items: string; revenue: number; product_cost: number; shipping: number; refunds: number; profit: number }
export interface SkuRow { sku: string; title: string; n: number; profit: number; losing: number }
export interface Bucket { reason: string; n: number; profit: number; owed: number | null }
export interface Todo { order_id: string; day: string; reason: string; profit: number }
export interface BriefData {
  reportDay: string;                // YYYY-MM-DD (2 days ago, Toronto)
  day: DayRow | null;
  adsDay: number; fixedDay: number; // daily share of month ads / fixed (BB share)
  mtd: { orders: number; revenue: number; verified_profit: number; unresolved_profit: number; ads: number; other: number; fixed: number };
  prev: { orders: number; revenue: number; verified_profit: number };
  losers: Loser[];
  skus7: SkuRow[]; skus30: SkuRow[];
  unresolved: Bucket[];
  todo: Todo[];
  cash: { amazon_out: number; stallion_out: number; amazon_refund_in: number };
}

export const TEAM_ACTION: Record<string, string> = {
  "refunded, Amazon cost not recovered": "Return item to Amazon / chase the Amazon refund",
  "label, no Amazon #, no landed cost": "Type the Amazon # on the Best Buy order (or give Davinder a landed cost)",
  "Amazon # used on several BB orders": "Fix the wrong Amazon # on one of the orders",
  "Amazon # typed, email missing": "Check the Amazon # for a typo",
  "Stallion label but Amazon shipped to customer": "Check: label bought by mistake? Void it if unused",
  "Amazon to warehouse, no Stallion label": "Ship it from the warehouse",
  "revenue not synced from Best Buy": "Auto: fixes itself on next sync",
  "estimated cost (tax or SKU average)": "Auto: check tax on the Amazon email",
  "not shipped, not refunded": "Ship or cancel today (hurts Best Buy metrics)",
};

export const money = (n: number | null | undefined) => {
  const v = Number(n ?? 0);
  const s = Math.abs(v).toLocaleString("en-CA", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  return (v < 0 ? "−$" : "$") + s;
};
const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}%` : "–");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function whyLost(l: Loser): string {
  if (l.refunds < 0) return "partial refund";
  if (-l.product_cost >= 0.9 * l.revenue) return "Amazon cost ≥ 90% of sale price";
  if (l.revenue > 0 && -l.shipping > 0.3 * l.revenue) return "label ate the margin";
  return "thin margin";
}

function table(head: string[], rows: (string | number)[][]): string {
  if (!rows.length) return "<p><i>None.</i></p>";
  const th = head.map((h) => `<th style="text-align:left;padding:4px 8px;border-bottom:1px solid #ccc">${h}</th>`).join("");
  const tr = rows.map((r) => `<tr>${r.map((c) => `<td style="padding:4px 8px;border-bottom:1px solid #eee">${c}</td>`).join("")}</tr>`).join("");
  return `<table style="border-collapse:collapse;font-size:14px">${th ? `<tr>${th}</tr>` : ""}${tr}</table>`;
}

export function renderBrief(d: BriefData): { subject: string; html: string } {
  const day = d.day;
  const dayNet = day ? day.verified_profit - d.adsDay - d.fixedDay : 0;
  const mtdNet = d.mtd.verified_profit - d.mtd.ads - d.mtd.other - d.mtd.fixed;
  const subject = `Finance Guy – ${d.reportDay}: ${day ? money(day.verified_profit) + " verified, net " + money(dayNet) : "no orders"}`;
  const parts: string[] = [];

  parts.push(`<h2 style="margin:0 0 8px">${d.reportDay} (2 days ago, settled)</h2>`);
  parts.push(day ? table(["", ""], [
    ["Orders / revenue", `${day.orders} / ${money(day.revenue)}`],
    ["<b>Verified order profit</b>", `<b>${money(day.verified_profit)}</b> (${day.verified_orders} orders, ${pct(day.verified_profit, day.revenue)})`],
    ["Ads share (month ÷ days)", money(-d.adsDay)],
    ["Fixed costs share (80%)", money(-d.fixedDay)],
    ["<b>Net (verified)</b>", `<b>${money(dayNet)}</b>`],
    ["Unresolved (not in totals)", `${money(day.unresolved_profit)} on ${day.unresolved_orders} order${day.unresolved_orders === 1 ? "" : "s"}`],
    ["Excluded (not shipped / too new)", `${day.excluded_orders} orders, ${money(day.excluded_revenue)}`],
  ]) : "<p>No orders.</p>");

  parts.push(`<h3>Month to date (1st → ${d.reportDay})</h3>`);
  parts.push(table(["", "This month", "Last month, same days"], [
    ["Orders", d.mtd.orders, d.prev.orders],
    ["Revenue", money(d.mtd.revenue), money(d.prev.revenue)],
    ["Verified order profit", money(d.mtd.verified_profit), money(d.prev.verified_profit)],
    ["Ads (invoiced so far)", money(-d.mtd.ads), ""],
    ["Fixed (80%, pro-rata) + BB fees", money(-(d.mtd.fixed + d.mtd.other)), ""],
    ["<b>Net (verified)</b>", `<b>${money(mtdNet)}</b>`, ""],
    ["Unresolved (not in net)", money(d.mtd.unresolved_profit), ""],
  ]));

  parts.push(`<h3>Losing orders on ${d.reportDay}</h3>`);
  parts.push(table(["Order", "Item", "Sold", "Cost", "Label", "Profit", "Why"],
    d.losers.map((l) => [l.order_id, esc(l.items), money(l.revenue), money(l.product_cost), money(l.shipping), money(l.profit), whyLost(l)])));

  parts.push("<h3>SKUs losing money (verified orders)</h3>");
  parts.push("<p><b>Last 7 days</b></p>" + table(["SKU", "Product", "Orders", "Losing", "Profit"],
    d.skus7.map((s) => [s.sku, esc(s.title), s.n, s.losing, money(s.profit)])));
  parts.push("<p><b>Last 30 days</b></p>" + table(["SKU", "Product", "Orders", "Losing", "Profit"],
    d.skus30.map((s) => [s.sku, esc(s.title), s.n, s.losing, money(s.profit)])));

  parts.push("<h3>Unresolved money since Jul 1 — team to fix</h3>");
  parts.push(table(["Reason", "Orders", "Profit", "Owed to us", "Team action"],
    d.unresolved.map((b) => [esc(b.reason), b.n, money(b.profit), b.owed ? money(b.owed) : "", TEAM_ACTION[b.reason] ?? ""])));

  parts.push("<h3>Fix list (newest unresolved, last 14 days)</h3>");
  parts.push(table(["Order", "Date", "Reason", "Profit now"], d.todo.map((t) => [t.order_id, t.day, esc(t.reason), money(t.profit)])));

  parts.push("<h3>Cash this month</h3>");
  parts.push(table(["", ""], [
    ["Amazon purchases out", money(-d.cash.amazon_out)],
    ["Stallion top-ups out", money(-d.cash.stallion_out)],
    ["Amazon refunds in", money(d.cash.amazon_refund_in)],
    ["Best Buy payouts in", "<i>not tracked yet</i>"],
  ]));
  parts.push(`<p style="color:#666;font-size:12px">Verified = every cost from a source (Amazon email, Stallion bill, Best Buy ledger, landed cost). Unresolved is shown apart and never mixed into net. Not yet included: accounting, insurance, bank fees.</p>`);

  return { subject, html: `<div style="font-family:Arial,sans-serif;max-width:860px">${parts.join("\n")}</div>` };
}
