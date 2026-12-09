import { test } from "node:test";
import assert from "node:assert/strict";
import { isIntelcom, parseIntelcom } from "../src/lib/intelcom.js";
import { deriveStatus, parseTracking } from "../src/lib/tracking.js";

// Shape from intelcom.ca/cfworker/v3/tracking/{id}/ (timestamps in seconds)
const icomBody = (list: any[]) => ({ success: true, data: { code: "ok", result: { tracking_id: "SE261206F9X5", status_list: list } } });
const ev = (ts: number, long: string, city?: string, isDelivered = false) =>
  ({ timestamp: ts, statusCode: 10, labels: { en: { shortLabel: long, longLabel: long } }, package_location: { address: { city, state_province: "ON" } }, isDelivered });

// Stallion's feed for 269383014-A on 2026-12-09: stuck at the Stallion hub
const stallion = { data: { status: "processing", events: [
  { status: "ready", description: "Label created", occurred_at: "2026-12-06T10:56:33-05:00" },
  { status: "processing", description: "Received at Brampton ON, CA", occurred_at: "2026-12-07T15:27:49-05:00" },
  { status: "processing", description: "Received at Mississauga ON, CA", occurred_at: "2026-12-07T23:57:20-05:00" },
] } };

test("isIntelcom: SE labels and carrier name", () => {
  assert.equal(isIntelcom("SE261206F9X5"), true);
  assert.equal(isIntelcom("SW20CD741DBD", "pt.220"), false);
  assert.equal(isIntelcom("4015988174595181", "canada_post.expedited"), false);
  assert.equal(isIntelcom("X", "intelcom.standard"), true);
});

test("parseIntelcom maps events, seconds timestamps and delivered flag", () => {
  const ic = parseIntelcom(icomBody([ev(1796700000, "Arrived at Terminal Location", "Mississauga"), ev(1796800000, "Delivered", "Ottawa", true)]))!;
  assert.equal(ic.events.length, 2);
  assert.equal(ic.events[0]!.at, new Date(1796700000 * 1000).toISOString());
  assert.equal(ic.events[1]!.status, "delivered");
  assert.equal(ic.events[0]!.source, "intelcom");
  assert.equal(parseIntelcom({ success: false }), null);
});

test("Intelcom scan moves a parcel Stallion still shows at its hub", () => {
  const alone = parseTracking(stallion);
  assert.equal(deriveStatus("processing", alone), "processing");
  const ic = parseIntelcom(icomBody([ev(Date.parse("2026-12-08T09:00:00-05:00") / 1000, "Received at Intelcom terminal", "Mississauga")]))!;
  const merged = parseTracking(stallion, ic.events);
  assert.equal(merged.stage, "with_carrier");          // "Received at ..." from Intelcom is a carrier scan, not Stallion's
  assert.equal(deriveStatus("processing", merged), "in_transit");
  assert.equal(merged.carrierScanAt, ic.events[0]!.at);
});

test("Intelcom delivered wins; info-only Intelcom events don't count as scans", () => {
  const pre = parseIntelcom(icomBody([ev(1796600000, "Package expected")]))!;
  assert.equal(parseTracking({ data: { status: "ready", events: [] } }, pre.events).stage, "ready");
  const del = parseIntelcom(icomBody([ev(1796900000, "Package delivered to front door", "Ottawa", true)]))!;
  const t = parseTracking(stallion, del.events);
  assert.equal(deriveStatus("processing", t), "delivered");
  assert.equal(t.deliveredAt, del.events[0]!.at);
});

test("same scan in both feeds is kept once", () => {
  const at = "2026-12-08T14:00:00.000Z";
  const t = parseTracking({ events: [{ status: "in_transit", description: "Arrived at Terminal Location", occurred_at: at }] },
    [{ status: "intelcom_10", description: "Arrived at Terminal Location", location: "Mississauga ON", at, source: "intelcom" }]);
  assert.equal(t.events.length, 1);
  assert.equal(t.events[0]!.source, "intelcom");
});

test("live 2026-12-09: Intelcom 'Data received' (code 0) at label time is not a drop-off or carrier scan", () => {
  // SE261127B72A: label bought 08:06:21Z, Intelcom 'Data received' 13 s later, real carrier scan the next day.
  const st = { data: { status: "delivered", events: [
    { status: "ready", description: "Label created", occurred_at: "2026-11-27T08:06:21Z" },
    { status: "processing", description: "Received at Brampton ON, CA", occurred_at: "2026-11-27T20:10:00Z" },
    { status: "delivered", description: "Delivered", occurred_at: "2026-11-30T19:20:59Z" },
  ] } };
  const ic = parseIntelcom(icomBody([
    { timestamp: "2026-11-27T08:06:34.596Z", statusCode: 0, labels: { en: { longLabel: "Data received" } } },
    { timestamp: "2026-11-28T09:15:00Z", statusCode: 105, labels: { en: { longLabel: "Received" } } },
    { timestamp: "2026-11-30T19:19:59.406Z", statusCode: 400, labels: { en: { longLabel: "Delivered - No Signature" } }, isDelivered: true },
  ]))!;
  const t = parseTracking(st, ic.events);
  assert.equal(t.droppedOffAt, "2026-11-27T20:10:00Z");
  assert.equal(new Date(t.carrierScanAt!).toISOString(), "2026-11-28T09:15:00.000Z");
  assert.equal(new Date(t.deliveredAt!).toISOString(), "2026-11-30T19:19:59.406Z");
});
