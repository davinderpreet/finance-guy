import { test } from "node:test";
import assert from "node:assert/strict";
import { buildStallionShipment, pickCheapest, bbCarrier, itemValues } from "../src/lib/shipping.js";

const ret = { name: "LDAS", address1: "1 Test St", city: "Brampton", province_code: "ON", postal_code: "L6Y0A1", country_code: "CA", phone: "9050000000", email: "x@y.z" };
const to = { name: "Adrienne Milne", address1: "20 Princeton Crt", city: "Whitby", province_code: "on", postal_code: "l1m 2m3", country_code: "CA", phone: "289-892-5594" };

test("shipment follows Davinder's rules: 200 g, 6x4x6 in, insured, $79.99 declared", () => {
  const s = buildStallionShipment("269278645-A", to, [{ sku: "S858561", title: "Power Bank 40000mAh", quantity: 1 }], ret).shipments[0]!;
  assert.equal(s.return_address.city, "Brampton");
  assert.equal(s.to_address.email, "x@y.z");
  const { package_contents, ...dims } = s.packages[0]!;
  assert.deepEqual(dims, { weight: 200, weight_unit: "g", length: 6, width: 4, height: 6, size_unit: "in" });
  assert.equal(package_contents, "S858561 x1");
  assert.equal(s.insured, true);
  assert.equal(s.package_type, "Parcel");
  assert.equal(s.order_id, "269278645-A");
  assert.equal(s.to_address.postal_code, "L1M2M3");
  assert.equal(s.to_address.province_code, "ON");
  assert.equal(s.items[0]!.value, 79.99);
});

test("declared value never exceeds $79.99 across units", () => {
  const v = itemValues([{ sku: "A", title: "a", quantity: 2 }, { sku: "B", title: "b", quantity: 1 }]);
  const total = v.reduce((s, i) => s + i.value * i.quantity, 0);
  assert.ok(total <= 79.99 && total > 79.9, String(total));
});

test("cheapest trackable rate, ties to faster", () => {
  const r = pickCheapest([
    { service: "intelcom", total: 6.96, estimated_delivery_days: "2-3" },
    { service: "whiz", total: 6.71, estimated_delivery_days: "2-5" },
    { service: "cheap_untracked", total: 3, trackable: false },
    { service: "whiz_next", total: 6.71, estimated_delivery_days: "1" },
  ]);
  assert.equal(r!.service, "whiz_next");
  assert.equal(pickCheapest([]), null);
});

test("Best Buy carrier: registered code when known, else name + Stallion tracking URL", () => {
  const list = [{ code: "INTELCOM", label: "Intelcom" }, { code: "CPC", label: "Canada Post" }];
  assert.deepEqual(bbCarrier({ service: "x", carrier: "Intelcom", total: 6 }, "SE1", list), { carrier_code: "INTELCOM", tracking_number: "SE1" });
  assert.deepEqual(bbCarrier({ service: "x", service_name: "Whiz Delivery Standard", total: 6 }, "SW1", list),
    { carrier_name: "Whiz", carrier_url: "https://ship.stallion.ca/tracking/SW1", tracking_number: "SW1" });
});

import { colourOf, packDescription } from "../src/lib/shipping.js";
test("colour goes first so the packing team picks the right variant", () => {
  const t = "Power Bank Portable Charger 40000mAh,22.5W Fast Charging powerbank, Built-in 2 Output Cable, Charge 5 Devices, LCD Display for iPhone and Android Phones (Purple) - FREE SHIPPING";
  assert.equal(colourOf(t), "PURPLE");
  assert.match(packDescription({ sku: "S864661", title: t, quantity: 1 }), /^PURPLE \| S864661 \| Power Bank/);
  assert.equal(colourOf("USB C Charger Block 2Pack 20W"), null);
  assert.equal(colourOf("Laptop Bag (Grey, 15.6 inch) black zipper"), "GREY");
  assert.equal(packDescription({ sku: "S820627", title: "USB C Charger Block 2Pack 20W", quantity: 2 }), "S820627 | USB C Charger Block 2Pack 20W");
});

import { poBoxAddress } from "../src/lib/shipping.js";
test("PO Box given by the customer wins", () => {
  const base = { name: "Mike Bishop", city: "Beaverton", province_code: "ON", postal_code: "L0K1A0", country_code: "CA" };
  assert.deepEqual(poBoxAddress({ ...base, address1: "B32710 Hwy 12 PO Box 536" }), { ...base, address1: "PO BOX 536", address2: null });
  assert.equal(poBoxAddress({ ...base, address1: "12 Main St", address2: "P.O. Box 77" }).address1, "PO BOX 77");
  assert.equal(poBoxAddress({ ...base, address1: "20 Princeton Crt" }).address1, "20 Princeton Crt");
  assert.equal(poBoxAddress({ ...base, address1: "45 Boxwood Rd" }).address1, "45 Boxwood Rd");
});
