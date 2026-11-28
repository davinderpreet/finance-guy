import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUlineOrder } from "../src/lib/uline.js";
const body = `| CUSTOMER NUMBER | SHIP VIA | ORDER DATE | SHIP DATE | TERMS |
|---|---|---|---|---|
| 28379851 | CUST PICKUP | 07/27/26 | 07/27/26 | NET 30 |
| 800-295-5510 | uline.ca | ORDER # 55481703 PO # DAVINDER SHIPMENT 1 of 1 |
| QUANTITY | U/M | ITEM NUMBER | DESCRIPTION | UNIT PRICE | EXT. PRICE |
|---|---|---|---|---|---|
| 5 | CT | S-22394 | ULINE ECONOMY WHITE POLY BUBBLE MAILERS #2 - 8 1/2 X 12" | 41.00 | 205.00 | T |
| 150 | EA | S-4080 | 8 X 6 X 4" CORRUGATED BOXES | .64 | 96.00 | T |
| 1 | EA | S-22579T | COLLAPSIBLE TOTE - KHAKI | .00 | .00 | |
| | SUB-TOTAL 301.00 | SALES TAX 39.13 | HANDLING .00 | TOTAL 340.13 |`;
test("uline order confirmation", () => {
  const o = parseUlineOrder(body)!;
  assert.equal(o.order_no, "55481703"); assert.equal(o.order_date, "2026-07-27");
  assert.deepEqual(o.lines.map((l) => [l.qty, l.uom, l.item_no, l.unit_price, l.ext_price]), [[5, "CT", "S-22394", 41, 205], [150, "EA", "S-4080", 0.64, 96]]);
  assert.equal(o.lines[1]!.description, '8 X 6 X 4" CORRUGATED BOXES');
  assert.deepEqual([o.subtotal, o.tax, o.total], [301, 39.13, 340.13]);
});
test("plain-text layout without pipes", () => {
  const o = parseUlineOrder(`ORDER # 31349432\nORDER DATE\n02/09/25\n500\nEA\nS-4836\n9 X 8 X 4" CORRUGATED BOXES\n.87\n435.00\nSUB-TOTAL 435.00 SALES TAX 56.55 TOTAL 491.55`)!;
  assert.deepEqual(o.lines.map((l) => [l.qty, l.item_no, l.unit_price]), [[500, "S-4836", 0.87]]);
  assert.equal(o.total, 491.55);
});
