import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, parseDeliveryEmail, parseEtaDate, DELIVERY_KINDS, torontoDate } from "../src/lib/amazonEmail.js";

// Bodies trimmed from real Amazon.ca emails (Dec 2026). Customer names and addresses removed.
const sent = (iso: string) => new Date(iso);
const footer = "\n\n©2026 Amazon.com, Inc. or its affiliates. All rights reserved.";

test("classify: delivery-progress senders and subjects", () => {
  assert.equal(classify("Amazon.ca <shipment-tracking@amazon.ca>", "Out for delivery: \"Anker Power Bank...\""), "out_for_delivery");
  assert.equal(classify("Amazon.ca <order-update@amazon.ca>", "delivery attempted: \"Charger...\""), "delivery_attempted");
  assert.equal(classify("Amazon.ca <order-update@amazon.ca>", "Delivery update: \"USB-C Cable...\""), "delivery_delayed");
  assert.equal(classify("Amazon.ca <no-reply@amazon.ca>", "Delivery estimate update for your Amazon order #702-4089431-2853869"), "eta_update");
  assert.equal(classify("Amazon.ca <no-reply@amazon.ca>", "Delay in shipping your order #702-8055643-1309823"), "ship_delay");
  assert.equal(classify("Amazon.ca <payments-update@amazon.ca>", "Payment declined: Please update your payment method"), "payment_declined");
  // existing kinds untouched
  assert.equal(classify("Amazon.ca <shipment-tracking@amazon.ca>", "Shipped: \"Anker...\""), "shipped");
  assert.equal(classify("auto-confirm@amazon.ca", "Ordered: \"Anker...\""), "order");
  // look-alikes stay "other"
  assert.equal(classify("Amazon.ca <no-reply@amazon.ca>", "Your Amazon.ca account"), "other");
  assert.equal(classify("Amazon.ca <order-update@amazon.ca>", "Your package was delivered"), "other");
  assert.equal(classify("random@shop.com", "Out for delivery"), "other");
  for (const k of ["out_for_delivery", "delivery_attempted", "delivery_delayed", "eta_update", "ship_delay", "payment_declined"]) assert.ok(DELIVERY_KINDS.includes(k as never));
  assert.ok(!DELIVERY_KINDS.includes("shipped"));
});

test("out for delivery: today with a time window", () => {
  const body = "Your package is out for delivery!\n\nNow arriving today 1:30 p.m. - 3:30 p.m.\n\nTrack package\n\nOrder #\n702-1111111-2222222" + footer;
  const e = parseDeliveryEmail("out_for_delivery", body, "Out for delivery: \"Power Bank\"", sent("2026-12-08T15:05:00Z"));
  assert.deepEqual(e, { amazon_order_id: "702-1111111-2222222", kind: "out_for_delivery",
    eta_text: "Now arriving today 1:30 p.m. - 3:30 p.m.", eta_date: "2026-12-08", detail: null });
});

test("delivery attempted: no eta date, attempt line kept", () => {
  const body = "Your delivery was attempted\n\nDelivery attempted today at 1:47 p.m.\n\nWe'll try again on the next business day.\n\nOrder #\n702-3333333-4444444" + footer;
  const e = parseDeliveryEmail("delivery_attempted", body, "delivery attempted", sent("2026-12-07T19:00:00Z"))!;
  assert.equal(e.amazon_order_id, "702-3333333-4444444");
  assert.equal(e.eta_text, "Delivery attempted today at 1:47 p.m.");
  assert.equal(e.eta_date, null);
});

test("delivery update (delayed): tomorrow + previously expected", () => {
  const body = "Your package is delayed\n\nNow arriving tomorrow\n\nPreviously expected 29 November.\n\nOrder #\n702-5555555-6666666" + footer;
  const e = parseDeliveryEmail("delivery_delayed", body, "Delivery update", sent("2026-11-30T23:30:00Z"))!;  // 18:30 Toronto, Nov 30
  assert.equal(e.eta_date, "2026-12-01");
  assert.equal(e.detail, "previously expected 29 November");
});

test("delivery estimate update: full date in body, order id from subject", () => {
  const body = "Your Shipment is Delayed\n\nNow Arriving Thursday, December 10, 2026\n\nWe're sorry, your shipment is delayed." + footer;
  const e = parseDeliveryEmail("eta_update", body, "Delivery estimate update for your Amazon order #702-4089431-2853869", sent("2026-12-06T12:00:00Z"))!;
  assert.equal(e.amazon_order_id, "702-4089431-2853869");
  assert.equal(e.eta_date, "2026-12-10");
});

test("delay in shipping: no date, eta stays null", () => {
  const body = "Your Shipment is Delayed\n\nWe're sorry. Your order hasn't shipped yet. We'll email you when it ships." + footer;
  const e = parseDeliveryEmail("ship_delay", body, "Delay in shipping your order #702-8055643-1309823", sent("2026-12-05T12:00:00Z"))!;
  assert.equal(e.amazon_order_id, "702-8055643-1309823");
  assert.equal(e.eta_date, null);
  assert.equal(e.eta_text, null);
});

test("payment declined: bank reason in detail, no eta", () => {
  const body = "Your order is on hold because your payment was declined.\n\nYour bank reported insufficient funds on the card ending in 9706.\n\nOrder #702-4322143-2067467\n\nArriving December 12" + footer;
  const e = parseDeliveryEmail("payment_declined", body, "Payment declined", sent("2026-12-04T12:00:00Z"))!;
  assert.equal(e.amazon_order_id, "702-4322143-2067467");
  assert.equal(e.eta_date, null);
  assert.match(e.detail!, /insufficient funds on the card ending in 9706/);
  assert.match(e.detail!, /on hold/);
});

test("no order id anywhere -> null (skipped, not crashed)", () => {
  assert.equal(parseDeliveryEmail("out_for_delivery", "Now arriving today", "Out for delivery", sent("2026-12-08T15:00:00Z")), null);
});

test("parseEtaDate edge cases", () => {
  const dec9 = sent("2026-12-09T17:00:00Z");  // Wednesday Dec 9 in Toronto
  assert.equal(parseEtaDate("today", dec9), "2026-12-09");
  assert.equal(parseEtaDate("tomorrow", dec9), "2026-12-10");
  assert.equal(parseEtaDate("Friday", dec9), "2026-12-11");
  assert.equal(parseEtaDate("Wednesday", dec9), "2026-12-16");         // same weekday = next week
  assert.equal(parseEtaDate("14 December - 21 December", dec9), "2026-12-21");   // range -> latest
  assert.equal(parseEtaDate("December 14 - December 21", dec9), "2026-12-21");
  assert.equal(parseEtaDate("2 January", dec9), "2027-01-02");          // year rollover
  assert.equal(parseEtaDate("29 November", dec9), "2026-11-29");        // recent past stays this year
  assert.equal(parseEtaDate("Monday, January 4, 2027", dec9), "2027-01-04");
  assert.equal(parseEtaDate("soon", dec9), null);
  // late-evening UTC is still the previous day in Toronto
  assert.equal(torontoDate(sent("2026-12-10T03:00:00Z")), "2026-12-09");
  assert.equal(parseEtaDate("today", sent("2026-12-10T03:00:00Z")), "2026-12-09");
});

// Real Gmail bodies (Nov-Dec 2026), customer names/towns and card digits replaced. Each must classify and parse exactly.
import { readFileSync } from "node:fs";
const real = JSON.parse(readFileSync(new URL("./fixtures/amazon_delivery_real.json", import.meta.url), "utf8")) as
  { name: string; from: string; subject: string; date: string; body: string; expect: Record<string, unknown> }[];
for (const c of real) {
  test(`real email: ${c.name}`, () => {
    const kind = classify(c.from, c.subject);
    assert.equal(kind, c.expect.kind);
    assert.deepEqual(parseDeliveryEmail(kind, c.body, c.subject, new Date(c.date)), c.expect);
  });
}
