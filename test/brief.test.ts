import { test } from "node:test";
import assert from "node:assert/strict";
import { renderBrief, whyLost, money, type BriefData, type Loser } from "../src/lib/brief.js";
import { buildMime } from "../src/lib/gmail.js";

const base: BriefData = {
  reportDay: "2026-11-27",
  day: { orders: 47, revenue: 2280.24, verified_orders: 46, verified_profit: 372.85, unresolved_orders: 1, unresolved_profit: 9.51, excluded_orders: 12, excluded_revenue: 841.56 },
  adsDay: 254.76, fixedDay: 43.42,
  mtd: { orders: 596, revenue: 48942, verified_profit: 9340, unresolved_profit: -309, ads: 7388, other: -13, fixed: 1172.4 },
  prev: { orders: 679, revenue: 85569, verified_profit: 10161 },
  losers: [{ order_id: "1-A", items: "S1 Heater <x1>", revenue: 59.99, product_cost: -99.99, shipping: 0, refunds: 0, profit: -50 }],
  skus7: [], skus30: [{ sku: "S1", title: "Heater", n: 3, profit: -77, losing: 1 }],
  unresolved: [{ reason: "refunded, Amazon cost not recovered", n: 115, profit: -15464, owed: 15208 }],
  todo: [], cash: { amazon_out: 31282, stallion_out: 3520, amazon_refund_in: 3579 },
};

test("brief: day net = verified - ads share - fixed share; unresolved kept out", () => {
  const { subject, html } = renderBrief(base);
  assert.match(subject, /2026-11-27: \$373 verified, net \$75/);
  assert.match(html, /Return item to Amazon/);
  assert.match(html, /\$15,208/);
  assert.match(html, /Heater &lt;x1&gt;/);   // escaped
  assert.match(html, /<i>None\.<\/i>/);      // empty 7-day SKU table
});

test("brief: no orders day", () => {
  assert.match(renderBrief({ ...base, day: null }).subject, /no orders/);
});

test("whyLost + money", () => {
  const l: Loser = base.losers[0]!;
  assert.equal(whyLost(l), "Amazon cost ≥ 90% of sale price");
  assert.equal(whyLost({ ...l, product_cost: -10, shipping: -12.72, revenue: 18.99 }), "label ate the margin");
  assert.equal(whyLost({ ...l, refunds: -5 }), "partial refund");
  assert.equal(money(-1234.4), "−$1,234");
});

test("mime is base64 html with encoded subject", () => {
  const m = buildMime("a@b.c", "Finance Guy – x", "<b>hi</b>");
  assert.match(m, /Subject: =\?UTF-8\?B\?/);
  assert.match(m, /Content-Type: text\/html/);
  assert.equal(Buffer.from(m.split("\r\n\r\n")[1]!, "base64").toString(), "<b>hi</b>");
});
