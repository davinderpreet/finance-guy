import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStallionEmail } from "../src/lib/stallionEmail.js";

test("claim status", () => {
  const [e] = parseStallionEmail("Claim Status Update - 261102E05F",
    "# Hello!\n\nThe status of your claim for shipment ID 261102E05F has been updated to Approved.\n\nRegards");
  assert.deepEqual([e!.kind, e!.ref, e!.status], ["claim", "261102E05F", "approved"]);
  assert.equal(parseStallionEmail("Claim Status Update - 261006BMHA", "has been updated to Denied.\n")[0]!.status, "denied");
});

test("postage expiring", () => {
  const [e] = parseStallionEmail("Postage Expiring",
    " Postage Expiring # Postage Expiring\n\nYou have 3 days left to use or void the postage on 1 shipment. The postage will expire if no action is taken.\n\n*Reference:* [261111IFDX](https://ship.stallionexpress.ca/shipments?search=261111IFDX)\n[View Shipment](https://ship.stallionexpress.ca/shipments?search=261111IFDX)");
  assert.deepEqual([e!.kind, e!.ref, e!.due_days], ["postage_expiring", "261111IFDX", 3]);
});

test("return ready + reminder + storage", () => {
  const [r] = parseStallionEmail("Your Return Shipments are Ready for Pickup",
    "Your return shipment has arrived at our Mississauga branch and is ready for pickup.\n\nRETURN ID\n114069_SE261118YEQI\n");
  assert.deepEqual([r!.kind, r!.ref, r!.tracking, r!.status], ["return_pickup", "114069_SE261118YEQI", "SE261118YEQI", "ready"]);
  assert.match(r!.detail, /Mississauga/);
  const [m] = parseStallionEmail("Return Ready for Pickup",
    "We noticed that you still haven't picked up the following returns: 114069_SWBFED247303. You still have 5 days left to have this return claimed.");
  assert.deepEqual([m!.status, m!.tracking, m!.due_days], ["reminder", "SWBFED247303", 5]);
  const [s] = parseStallionEmail("End of Free Storage", "Your free storage for the following returns: 114069_SE2608045CD5 has expired.");
  assert.deepEqual([s!.kind, s!.tracking], ["storage_fee", "SE2608045CD5"]);
});

test("ops issue", () => {
  const out = parseStallionEmail("Ops Issues Reported - October 14, 2026",
    "# Hello!\n\nOur Operations team reported one issue on October 14, 2026.\n\n**Void Request - 261009MR3S**\n\nThis will be sent back to your home branch for pickup. Thank you\n\nView Notifications: https://ship.stallionexpress.ca/notifications");
  assert.equal(out.length, 1);
  assert.deepEqual([out[0]!.kind, out[0]!.ref, out[0]!.status], ["ops_issue", "261009MR3S", "void request"]);
});

test("ignored emails", () => {
  assert.deepEqual(parseStallionEmail("Credit Receipt 54270271", "Your credits have been added successfully!"), []);
  assert.deepEqual(parseStallionEmail("834126 is your Stallion sign-in code", "code"), []);
});
