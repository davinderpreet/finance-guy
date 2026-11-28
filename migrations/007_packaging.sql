-- Packaging: pack sizes (ULINE sells mailers/bags/labels by the carton), ULINE orders, recipes.
ALTER TABLE finance.packaging_materials ADD COLUMN IF NOT EXISTS qty_per_uom integer;   -- pieces per U/M (EA=1, CT=100...)
ALTER TABLE finance.packaging_materials ADD COLUMN IF NOT EXISTS price_per_uom numeric(12,4);
ALTER TABLE finance.packaging_price_history ADD COLUMN IF NOT EXISTS uom varchar;
ALTER TABLE finance.packaging_price_history ADD COLUMN IF NOT EXISTS price_per_uom numeric(12,4);
ALTER TABLE finance.packaging_price_history ALTER COLUMN unit_cost DROP NOT NULL;     -- null until pack size known

CREATE TABLE IF NOT EXISTS finance.uline_orders (
  order_no     varchar PRIMARY KEY,
  order_date   date NOT NULL,
  subtotal     numeric(12,2),
  tax          numeric(12,2),
  total        numeric(12,2),
  source_msg_id varchar
);

-- Pack sizes verified on uline.ca (Nov 2026). EA items are 1 per unit automatically.
INSERT INTO finance.packaging_materials (uline_item_no, description, uom, qty_per_uom) VALUES
 ('S-22394','ULINE ECONOMY WHITE POLY BUBBLE MAILERS #2 - 8 1/2 X 12"','CT',100),
 ('S-7778','ULINE BUBBLE-LINED POLYOLEFIN MAILERS #3 - 8 1/2 X 14 1/2"','CT',100),
 ('S-7544','ULINE BUBBLE-LINED POLYOLEFIN MAILERS #1 - 7 1/4 X 12"','CT',100),
 ('S-22455','ULINE ECONOMY GOLD BUBBLE MAILERS #1 - 7 1/4 X 12"','CT',100),
 ('S-1294','4 X 6" 2 MIL RECLOSABLE BAGS','CT',1000),
 ('S-8376','FANFOLD DIRECT THERMAL LABELS - 4 X 6"','CT',4000)
ON CONFLICT (uline_item_no) DO UPDATE SET qty_per_uom = EXCLUDED.qty_per_uom;

-- sku_packaging: sku='*' = used once per shipped order (shipping label, tape), not per unit.
COMMENT ON TABLE finance.sku_packaging IS 'Packaging recipe per SKU (qty_per_unit per unit sold). sku=''*'' means once per shipped order.';
