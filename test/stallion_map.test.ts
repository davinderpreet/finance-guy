import { test } from "node:test";
import assert from "node:assert/strict";
import { mapShipment, mapTransaction } from "../src/lib/stallion.js";
test("maps a v5-style shipment", () => {
  const l = mapShipment({ id: 991, tracking_code: "SE2611273ZP3", created_at: "2026-11-27T15:00:00Z",
    rate: { rate: 9.85, tax: 1.28, total: 11.13 }, to_address: { name: "Aly Denis", postal_code: "S7K 1A1" }, status: "shipped" });
  assert.deepEqual([l.shipment_id, l.tracking, l.cost, l.tax, l.to_postal, l.is_return], ["991", "SE2611273ZP3", 9.85, 1.28, "S7K 1A1", false]);
});
test("maps a billing transaction adjustment", () => {
  const t = mapTransaction({ id: "t1", shipment_id: 991, amount: 3.4, type: "Adjustment", created_at: "2026-11-28T00:00:00Z", adjustment: { reason: "Weight" } });
  assert.deepEqual([t.id, t.shipment_id, t.amount, t.type, t.reason], ["t1", 991, 3.4, "adjustment", "Weight"]);
});
