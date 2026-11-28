import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOrderEmail, parseRefundEmail, classify } from "../src/lib/amazonEmail.js";
import { splitTax, splitRefund } from "../src/lib/tax.js";

const head = "Your Orders\n\nThanks for your order!\nOrdered\n\nShipped\n\nOut for delivery\n\nDelivered\n\nArriving Sunday\n\n";
const tail = "\n\n©2026 Amazon.com, Inc. or its affiliates.";
const email = (shipTo: string, id: string, items: string, total: string) =>
  `${head}${shipTo}\n\nOrder #\n${id}\n\nView or edit order\nhttps://www.amazon.ca/your-orders/order-details?orderID=${id}\n\n${items}\n\nTotal\n${total} CAD${tail}`;

const ON = { recoverable_pct: 0.13, nonrecoverable_pct: 0 };
const QC = { recoverable_pct: 0.05, nonrecoverable_pct: 0.09975 };
const SK = { recoverable_pct: 0.05, nonrecoverable_pct: 0.06 };

test("warehouse order, ON HST, tax rounded per unit (qty 2)", () => {
  const [o] = parseOrderEmail(email("LDAS – Brampton, Ontario", "702-5783627-2371420",
    `* DIGIROOT Fast Charge iPad Pencil 2026-2018, Palm Rejection Tilt Sensitivity | stylus for iPad 11/10/9/8/7/6, ipad Air 5/4/3/M3/M2, ipad Pro M4/12.9"/11", iPad mini 7/6/5\n  Quantity: 2\n  15.19 CAD`, "34.32"));
  assert.ok(o);
  assert.equal(o.amazon_order_id, "702-5783627-2371420");
  assert.equal(o.ships_to_warehouse, true);
  assert.equal(o.ship_to_province, "ON");
  assert.equal(o.item_subtotal, 30.38);
  const t = splitTax(o.items, 0, o.total_charged!, ON);
  assert.deepEqual(t, { pretax_cost: 30.38, discount: 0, tax_total: 3.94, tax_expected: 3.94, tax_recoverable: 3.94, tax_nonrecoverable: 0, tax_check: "ok" });
});

test("direct-to-customer Quebec: QST is a cost", () => {
  const [o] = parseOrderEmail(email("Arbour – Saint-Thomas, Quebec", "702-2451112-2202601",
    "* PDBEST PowerBank 60000mAh Fast Charging,Portable Charger 22.5W with Lanyard | Power Bank with USB C\n  Quantity: 1\n  47.48 CAD", "54.59"));
  assert.ok(o);
  assert.equal(o.ships_to_warehouse, false);
  assert.deepEqual([o.ship_to_name, o.ship_to_city, o.ship_to_province], ["Arbour", "Saint-Thomas", "QC"]);
  const t = splitTax(o.items, 0, o.total_charged!, QC);
  assert.equal(t.tax_total, 7.11);
  assert.equal(t.tax_check, "ok");
  assert.equal(t.tax_nonrecoverable, 4.74); // QST share
  assert.equal(t.tax_recoverable, 2.37);    // GST share
});

test("direct-to-customer Saskatchewan: PST is a cost", () => {
  const [o] = parseOrderEmail(email("Denis – Saskatoon, Saskatchewan", "702-2501815-8048251",
    "* Walking Pad Treadmill with Handle Bar for Home Small (Black) | OurPeace Electric Mini Running Treadmill\n  Quantity: 1\n  123.1 CAD", "136.64"));
  assert.ok(o);
  const t = splitTax(o.items, 0, o.total_charged!, SK);
  assert.equal(t.tax_total, 13.54);
  assert.equal(t.tax_check, "ok");
  assert.equal(t.tax_nonrecoverable, 7.39);
  assert.equal(t.tax_recoverable, 6.15);
});

test("Black Friday discount: cost = what was charged, not listed price (real NS order)", () => {
  const NS = { recoverable_pct: 0.14, nonrecoverable_pct: 0 };
  const t = splitTax([{ unit_price: 35.99, quantity: 1 }], 0, 36.92, NS);
  assert.equal(t.tax_check, "discount_applied");
  assert.equal(t.pretax_cost, 32.39);
  assert.equal(t.discount, 3.6);
  assert.equal(t.tax_total, 4.53);
});
test("QC discount keeps QST as cost on the discounted price (real order 639.98 -> 699.02)", () => {
  const t = splitTax([{ unit_price: 319.99, quantity: 2 }], 0, 699.02, QC);
  assert.equal(t.pretax_cost, 607.98);
  assert.equal(t.discount, 32);
  assert.equal(t.tax_nonrecoverable, 60.64);
});

test("refund email incl. tax -> pre-tax", () => {
  const r = parseRefundEmail("Return summary\n\nOrder #702-4949083-7500262\n\nRefund subtotal $18.07\nTotal refund* $18.07\n");
  assert.deepEqual(r, { amazon_order_id: "702-4949083-7500262", total_refund: 18.07 });
  assert.deepEqual(splitRefund(18.07, ON), { refund_pretax: 15.99, refund_nonrecoverable_tax: 0 });
});

test("classify senders", () => {
  assert.equal(classify("auto-confirm@amazon.ca", 'Ordered: "LISEN..."'), "order");
  assert.equal(classify("return@amazon.ca", "Refund issued for DIGIROOT..."), "refund");
  assert.equal(classify("order-update@amazon.ca", "Return requested for order 702-5209911-4322666"), "return_request");
  assert.equal(classify("payments-update@amazon.ca", "Payment declined: ..."), "payment_declined");
});

test("payments-messages refund email", async () => {
  const { parseRefundEmail, classify } = await import("../src/lib/amazonEmail.js");
  assert.equal(classify("Amazon.ca <payments-messages@amazon.ca>", "Refund on order 702-4466523-2333823"), "refund");
  const r = parseRefundEmail("Hello, We are writing to confirm that we have processed your refund in the amount of CDN$ 316.72 for your Order 702-4466523-2333823 from BROWN LEAVES LLC.");
  assert.deepEqual(r, { amazon_order_id: "702-4466523-2333823", total_refund: 316.72 });
});

test("legacy Amazon.ca order confirmation (spring 2026)", async () => {
  const { parseLegacyOrderEmail, classify } = await import("../src/lib/amazonEmail.js");
  assert.equal(classify("auto-confirm@amazon.ca", 'Your Amazon.ca order of "USB C Headphones Wired for..."'), "order");
  const body = "Amazon.ca Order Confirmation\nOrder #702-3240588-2380256\nPO# 265928703-A\nwww.amazon.ca/ref=TE_tex_h\n\n     Your order will be sent to:\n               Pereira Brandon\n               Mississauga, Ontario\n               Canada\n\n    Order Total: CDN$ 12.29\n=====";
  const o = parseLegacyOrderEmail(body, 'Your Amazon.ca order of "USB C Headphones Wired for..."')!;
  assert.deepEqual([o.amazon_order_id, o.po, o.ship_to_name, o.ship_to_city, o.ship_to_province, o.total_charged, o.title, o.ships_to_warehouse],
    ["702-3240588-2380256", "265928703-A", "Pereira Brandon", "Mississauga", "ON", 12.29, "USB C Headphones Wired for", false]);
});
