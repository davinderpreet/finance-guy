import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveStatus, parseTracking } from "../src/lib/tracking.js";

// Shape from docs.stallion.ca GET /tracking/{tracking_number}. Event texts modelled on SE261128M6UE (269211039-A).
const atStallion = { data: { tracking_number: "SE261128M6UE", carrier: "Intelcom", status: "processing", events: [
  { status: "processing", description: "Received at Brampton ON", location: "Brampton, ON", occurred_at: "2026-12-03T14:12:00-05:00" },
  { status: "ready", description: "Label created", location: null, occurred_at: "2026-11-28T08:48:29-05:00" },
] } };

test("received at Stallion = dropped off, not with carrier: processing even if shipment says ready", () => {
  const t = parseTracking(atStallion);
  assert.equal(t.stage, "at_stallion");
  assert.equal(t.droppedOffAt, "2026-12-03T14:12:00-05:00");
  assert.equal(t.carrierScanAt, null);
  assert.equal(t.last?.description, "Received at Brampton ON");
  assert.equal(deriveStatus("ready", t), "processing");
  assert.equal(deriveStatus("processing", t), "processing");
});

test("carrier scan after Stallion = in_transit with real times", () => {
  const t = parseTracking({ data: { status: "in_transit", events: [
    { status: "in_transit", description: "Parcel scanned at Intelcom Mississauga depot", location: "Mississauga, ON", occurred_at: "2026-12-04T06:00:00Z" },
    ...atStallion.data.events] } });
  assert.equal(t.stage, "with_carrier");
  assert.equal(t.carrierScanAt, "2026-12-04T06:00:00Z");
  assert.equal(t.droppedOffAt, "2026-12-03T14:12:00-05:00");
  assert.equal(deriveStatus("processing", t), "in_transit");
});

test("delivered wins; out for delivery is not delivered", () => {
  const ofd = parseTracking({ events: [{ status: "in_transit", description: "Out for delivery", occurred_at: "2026-12-05T13:00:00Z" }] });
  assert.equal(ofd.deliveredAt, null);
  const d = parseTracking({ events: [
    { status: "delivered", description: "Delivered - left at front door", occurred_at: "2026-12-05T18:00:00Z" },
    { status: "in_transit", description: "Out for delivery", occurred_at: "2026-12-05T13:00:00Z" }] });
  assert.equal(d.deliveredAt, "2026-12-05T18:00:00Z");
  assert.equal(deriveStatus("in_transit", d), "delivered");
});

test("label only / no tracking: keep Stallion status; voided always wins", () => {
  const t = parseTracking({ data: { status: "ready", events: [{ status: "ready", description: "Shipment information received", occurred_at: "2026-12-03T10:00:00Z" }] } });
  assert.equal(t.stage, "ready");
  assert.equal(deriveStatus("ready", t), "ready");
  assert.equal(deriveStatus("processing", null), "processing");
  assert.equal(deriveStatus("voided", parseTracking(atStallion)), "voided");
});

// Real sequences from label_tracking.events, 2026-12-04.
const ev = (pairs: [string, string][]) => ({ events: pairs.map(([at, description]) => ({ description, status: description, occurred_at: at })) });

test("real: Intelcom tendered + received at Brampton = at Stallion, not with carrier", () => {
  const t = parseTracking(ev([["2026-12-03T16:05:58-05:00", "Tendered for Delivery"], ["2026-12-03T16:45:29-05:00", "Received at Brampton ON, CA"]]));
  assert.equal(t.stage, "at_stallion");
  assert.equal(t.droppedOffAt, "2026-12-03T16:45:29-05:00");
});

test("real: pt.220 Unassigned only = still ready (not dropped off)", () => {
  const t = parseTracking(ev([["2026-11-29T21:34:17-05:00", "Unassigned"]]));
  assert.equal(t.stage, "ready");
  assert.equal(deriveStatus("ready", t), "ready");
});

test("real: Intelcom full chain, carrier scan = Arrived at Terminal, not Stallion hub", () => {
  const t = parseTracking(ev([
    ["2026-11-28T08:00:00-05:00", "Label created"], ["2026-11-28T09:00:00-05:00", "Tendered for Delivery"],
    ["2026-11-28T15:00:00-05:00", "Received at Mississauga ON, CA"], ["2026-11-28T20:00:00-05:00", "In-transit from Mississauga ON, CA"],
    ["2026-11-29T03:00:00-05:00", "Arrived at Terminal Location"], ["2026-11-29T04:00:00-05:00", "Received from Prior Carrier"],
    ["2026-11-30T14:00:00-05:00", "Delivered"]]));
  assert.equal(t.droppedOffAt, "2026-11-28T15:00:00-05:00");
  assert.equal(t.carrierScanAt, "2026-11-29T03:00:00-05:00");
  assert.equal(t.deliveredAt, "2026-11-30T14:00:00-05:00");
});

test("real: pt.220 Stallion 'Processed' is Stallion; 'Assigned' is the carrier; Canada Post pickup is the carrier", () => {
  const t = parseTracking(ev([["2026-12-01T10:00:00-05:00", "Unassigned"], ["2026-12-01T15:00:00-05:00", "Received at Mississauga ON, CA"],
    ["2026-12-01T18:00:00-05:00", "Processed"], ["2026-12-01T19:00:00-05:00", "In-transit from Mississauga ON, CA"], ["2026-12-02T08:00:00-05:00", "Assigned"]]));
  assert.equal(t.carrierScanAt, "2026-12-02T08:00:00-05:00");
  const cp = parseTracking(ev([["2026-12-01T10:00:00-05:00", "Label printed, awaiting shipment"], ["2026-12-01T11:00:00-05:00", "Electronic information submitted by shipper"],
    ["2026-12-01T15:00:00-05:00", "Received at Mississauga ON, CA"], ["2026-12-02T09:00:00-05:00", "Shipment picked up by Canada Post"]]));
  assert.equal(cp.droppedOffAt, "2026-12-01T15:00:00-05:00");
  assert.equal(cp.carrierScanAt, "2026-12-02T09:00:00-05:00");
});
