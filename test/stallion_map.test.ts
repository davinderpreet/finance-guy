import { test } from "node:test";
import assert from "node:assert/strict";
import { mapShipment, mapTransaction } from "../src/lib/stallion.js";
// Real v5 samples (Nov 27 2026), trimmed.
test("shipment: order id, tracking, pre-tax cost incl. insurance", () => {
  const l = mapShipment({ id: 54688263, tracking_code: "SE26112826VH", order_id: "269185030-A", is_return: false,
    to_address: { name: "Dovzhuk Anna", postal_code: "K2E 7P5" }, rate: 5.42, tax: 0.78, total_paid: 6.79,
    status: "ready", created_at: "2026-11-27T21:06:47-05:00" });
  assert.deepEqual([l.shipment_id, l.tracking, l.order_ref, l.cost, l.tax], ["54688263", "SE26112826VH", "269185030-A", 6.01, 0.78]);
});
test("billing: shipment payment and top-up", () => {
  const p = mapTransaction({ id: 53895084, action: "subtract", total: 6.79, subtotal: 6.01, hst: 0.78, pst: 0, qst: 0, tax: 0.78,
    category: "Charge", type: "shipment_payment", shipment_id: 54688263, created_at: "2026-11-27T21:06:50-05:00" });
  assert.deepEqual([p.type, p.shipment_id, p.subtotal, p.nonrecoverable_tax, p.action], ["shipment_payment", "54688263", 6.01, 0, "subtract"]);
  const c = mapTransaction({ id: 53895005, action: "add", total: 50, subtotal: 50, category: "Payment", type: "credits_added", shipment_id: null });
  assert.deepEqual([c.type, c.shipment_id, c.total], ["credits_added", null, 50]);
});
