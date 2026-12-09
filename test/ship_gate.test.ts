import { test } from "node:test";
import assert from "node:assert/strict";
import { decideBuy, stockGateReason } from "../src/lib/shipGate.js";

const noStock = { all_own_stock: false, links: 0, to_warehouse: 0, direct: 0 };
const ownStock = { all_own_stock: true, links: 0, to_warehouse: 0, direct: 0 };

test("stock gate reasons (unchanged from before)", () => {
  assert.equal(stockGateReason(ownStock), null);
  assert.equal(stockGateReason(noStock), "not own stock and no Amazon order placed/linked yet");
  assert.equal(stockGateReason({ ...noStock, links: "1", to_warehouse: "1" }), null);
  assert.equal(stockGateReason({ ...noStock, links: "1", direct: "1" }), "Amazon ships this order directly to the customer: no Stallion label");
  assert.equal(stockGateReason({ ...noStock, links: 1 }), "Amazon order is linked but not shipping to the warehouse");
  assert.equal(stockGateReason(ownStock, "amazon"), "not own stock and no Amazon order placed/linked yet");
  assert.equal(stockGateReason(null), "not own stock and no Amazon order placed/linked yet");
});

test("plain buy: own stock in SHIPPING goes and ships on Best Buy", () => {
  assert.deepEqual(decideBuy({ state: "SHIPPING", hasLabel: false, gate: ownStock }), { verdict: "go", bb: "ship" });
});

test("plain buy: missing landed cost is blocked, with the override hint", () => {
  const d = decideBuy({ state: "SHIPPING", hasLabel: false, gate: noStock });
  assert.equal(d.verdict, "block");
  assert.match((d as any).reason, /^not own stock and no Amazon order placed\/linked yet \(Davinder can approve this one with override=true\)$/);
});

test("override: missing landed cost goes, note says why", () => {
  const d = decideBuy({ state: "SHIPPING", override: true, hasLabel: false, gate: noStock });
  assert.equal(d.verdict, "go");
  assert.equal((d as any).bb, "ship");
  assert.match((d as any).note, /override: not own stock/);
});

test("override passes amazon-direct gate and amazon hold", () => {
  assert.equal(decideBuy({ state: "SHIPPING", override: true, hasLabel: false, gate: { ...noStock, links: 1, direct: 1 } }).verdict, "go");
  const d = decideBuy({ state: "SHIPPING", override: true, hasLabel: false, gate: ownStock, hold: { kind: "amazon" } });
  assert.equal(d.verdict, "go");
  assert.match((d as any).note, /amazon hold/);
});

test("override never passes a 'hold' hold", () => {
  const d = decideBuy({ state: "SHIPPING", override: true, hasLabel: false, gate: ownStock, hold: { kind: "hold", reason: "bad address" } });
  assert.deepEqual(d, { verdict: "block", reason: "on hold: bad address (release the hold first)" });
});

test("override never buys a second label", () => {
  const d = decideBuy({ state: "SHIPPING", override: true, hasLabel: true, gate: noStock });
  assert.equal(d.verdict, "skip");
  assert.match((d as any).reason, /already has a Stallion label .*reship=true/);
});

test("override labels a CLOSED / SHIPPED / RECEIVED order, tracking only", () => {
  for (const state of ["CLOSED", "SHIPPED", "RECEIVED"]) {
    const d = decideBuy({ state, override: true, hasLabel: false, gate: noStock });
    assert.equal(d.verdict, "go", state);
    assert.equal((d as any).bb, "tracking_only", state);
    assert.match((d as any).note, new RegExp(`Best Buy order is ${state}, label only`));
  }
});

test("without override CLOSED is skipped with hint; CANCELED/REFUSED never", () => {
  const d = decideBuy({ state: "CLOSED", hasLabel: false, gate: ownStock });
  assert.deepEqual(d, { verdict: "skip", reason: "Best Buy order is CLOSED, not awaiting shipment (Davinder can approve this one with override=true)" });
  for (const state of ["CANCELED", "REFUSED"]) {
    const o = decideBuy({ state, override: true, hasLabel: false, gate: ownStock });
    assert.deepEqual(o, { verdict: "skip", reason: `Best Buy order is ${state}, not awaiting shipment` });
  }
});

test("SHIPPED order that already has a label points to reship, not override", () => {
  assert.deepEqual(decideBuy({ state: "SHIPPED", hasLabel: true, gate: ownStock }),
    { verdict: "skip", reason: "Best Buy order is SHIPPED, not awaiting shipment and already has a Stallion label (a second one only as reship=true)" });
});

test("waiting states wait, even with override", () => {
  for (const state of ["WAITING_ACCEPTANCE", "WAITING_DEBIT_PAYMENT", "STAGING"])
    assert.equal(decideBuy({ state, override: true, hasLabel: false, gate: ownStock }).verdict, "wait");
});

test("reship unchanged: skips label + stock gate, tracking only, not CLOSED", () => {
  assert.deepEqual(decideBuy({ state: "SHIPPED", reship: true, hasLabel: true, gate: noStock }), { verdict: "go", bb: "tracking_only" });
  assert.deepEqual(decideBuy({ state: "SHIPPING", reship: true, hasLabel: true, gate: noStock, hold: { kind: "hold" } }), { verdict: "go", bb: "tracking_only" });
  assert.equal(decideBuy({ state: "CLOSED", reship: true, hasLabel: true, gate: noStock }).verdict, "skip");
});

test("external (Shopify): only the duplicate-label guard", () => {
  assert.deepEqual(decideBuy({ state: "SHIPPING", external: true, hasLabel: false }), { verdict: "go", bb: "none" });
  assert.equal(decideBuy({ state: "SHIPPING", external: true, hasLabel: true }).verdict, "skip");
});
