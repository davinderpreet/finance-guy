import { test } from "node:test";
import assert from "node:assert/strict";
import { mapOrder } from "../src/jobs/mirakl_sync.js";
import type { MiraklOrder } from "../src/lib/mirakl.js";

const order: MiraklOrder = {
  order_id: "269130004-A",
  order_state: "RECEIVED",
  created_date: "2026-11-27T14:06:00Z",
  last_updated_date: "2026-11-27T20:00:00Z",
  shipping_tracking: "STALLION123",
  shipping_company: "Stallion Express",
  references: { order_reference_for_seller: "702-5066612-2692238, 702-1111111-2222222" },
  order_lines: [
    { order_line_id: "269130004-A-1", offer_sku: "S781749", quantity: 1, price: 54.99, total_price: 54.99, shipping_price: 0,
      total_commission: 9.32, order_line_state: "RECEIVED",
      refunds: [{ id: 9001, amount: 54.99, shipping_amount: 0, commission_total_amount: 7.45, created_date: "2026-12-02T10:00:00Z", reason_code: "DAMAGED", state: "REFUNDED" },
                { id: 9002, amount: 10, state: "WAITING_REFUND" }] },
  ],
};

test("maps refs and amazon ids from seller reference", () => {
  const m = mapOrder(order);
  assert.equal(m.ref.shop_reference, "702-5066612-2692238, 702-1111111-2222222");
  assert.equal(m.ref.tracking_number, "STALLION123");
  assert.deepEqual(m.amazonIds, ["702-5066612-2692238", "702-1111111-2222222"]);
});

test("maps only completed refunds with commission give-back", () => {
  const m = mapOrder(order);
  assert.equal(m.refundEvents.length, 2);
  assert.deepEqual(m.refundEvents.map((e) => [e.event_type, e.amount]), [["customer_refund", -54.99], ["commission_refund", 7.45]]);
});

test("line revenue + commission, nothing for canceled orders", () => {
  const m = mapOrder(order);
  assert.deepEqual(m.lineEvents.map((e) => [e.event_type, e.amount]), [["revenue_item", 54.99], ["commission", -9.32]]);
  const c = mapOrder({ ...order, order_state: "CANCELED" });
  assert.equal(c.lineEvents.length, 0);
});

test("no seller reference -> no amazon ids", () => {
  const m = mapOrder({ ...order, references: { order_reference_for_customer: "QC" } });
  assert.equal(m.ref.shop_reference, null);
  assert.deepEqual(m.amazonIds, []);
});
