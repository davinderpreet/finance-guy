-- Packaging rules (Davinder, Nov 28 2026):
--  * Every listed SKU ships in a bubble mailer; the 15-16" laptop bag ships in a 14.5x19 poly mailer (bought on Amazon, 100 pcs).
--  * 35K / N6 power banks: 2+ units in one order go in one 9x9x4 box.
--  * Every shipment uses one 4x6 thermal label.  * +10% wastage on all packaging material.
ALTER TABLE finance.sku_packaging ADD COLUMN IF NOT EXISTS min_qty integer NOT NULL DEFAULT 1;
ALTER TABLE finance.sku_packaging ADD COLUMN IF NOT EXISTS max_qty integer;              -- null = no upper bound
ALTER TABLE finance.sku_packaging ADD COLUMN IF NOT EXISTS per_unit boolean NOT NULL DEFAULT false; -- false = once per order line
COMMENT ON TABLE finance.sku_packaging IS 'Packaging per order line by SKU and line qty range. sku=''*'' = once per shipped order; sku=''DEFAULT'' = SKUs without their own rule.';

CREATE TABLE IF NOT EXISTS finance.settings (key varchar PRIMARY KEY, value text NOT NULL, note text);
INSERT INTO finance.settings VALUES ('packaging_wastage', '0.10', '10% wastage on packaging material')
ON CONFLICT (key) DO NOTHING;

-- Amazon-bought poly mailer (order 701-1598727-9666639, 2026-08-05: 100 pcs for 23.74 pre-tax).
INSERT INTO finance.packaging_materials (uline_item_no, description, uom, qty_per_uom, price_per_uom, unit_cost, last_invoice_no, last_invoice_date)
VALUES ('AMZ-POLY-14.5X19', 'BESTEASY white poly mailer 14.5x19 (Amazon, 100/pk)', 'PK', 100, 23.74, 0.2374, '701-1598727-9666639', '2026-08-05')
ON CONFLICT (uline_item_no) DO NOTHING;
INSERT INTO finance.packaging_price_history (uline_item_no, invoice_no, invoice_date, qty, uom, price_per_uom, unit_cost)
VALUES ('AMZ-POLY-14.5X19', '701-1598727-9666639', '2026-08-05', 1, 'PK', 23.74, 0.2374)
ON CONFLICT DO NOTHING;

INSERT INTO finance.sku_packaging (sku, uline_item_no, qty_per_unit, effective_from, min_qty, max_qty) VALUES
 ('*',           'S-8376',           1, '2026-01-01', 1, NULL),   -- label per shipment
 ('DEFAULT',     'S-22394',          1, '2026-01-01', 1, NULL),   -- mailer #2
 ('B09WHPDB6C',  'S-22394',          1, '2026-01-01', 1, NULL),   -- 10000mAh power bank
 ('LDAS-PB35K',  'S-22394',          1, '2026-01-01', 1, 1),
 ('LDAS-PB35K',  'S-21587',          1, '2026-01-01', 2, NULL),   -- 2+ -> 9x9x4 box
 ('S822800',     'S-22394',          1, '2026-01-01', 1, 1),      -- N6 35000mAh
 ('S822800',     'S-21587',          1, '2026-01-01', 2, NULL),
 ('B08TH8KKJW',  'S-7544',           1, '2026-01-01', 1, NULL),   -- 20W charger
 ('S825187',     'S-7544',           1, '2026-01-01', 1, NULL),   -- USB-C headphones
 ('S820627',     'S-7544',           1, '2026-01-01', 1, NULL),   -- 20W charger 2-pack
 ('LDAS-GC100W', 'S-7544',           1, '2026-01-01', 1, NULL),   -- 100W GaN
 ('S820629',     'S-7544',           1, '2026-01-01', 1, NULL),   -- USB-C cable
 ('S776163',     'AMZ-POLY-14.5X19', 1, '2026-01-01', 1, NULL)    -- 15-16" laptop bag
ON CONFLICT (sku, uline_item_no, effective_from) DO UPDATE SET min_qty=EXCLUDED.min_qty, max_qty=EXCLUDED.max_qty, qty_per_unit=EXCLUDED.qty_per_unit;
