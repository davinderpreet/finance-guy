ALTER TABLE finance.order_lines ADD COLUMN IF NOT EXISTS product_title text;
-- Best-known title per SKU (Mirakl order lines first, then the BB category / traffic tables).
CREATE OR REPLACE VIEW finance.v_sku_titles AS
SELECT sku, (array_agg(title ORDER BY pri))[1] AS title FROM (
  SELECT sku, product_title title, 1 pri FROM finance.order_lines WHERE product_title IS NOT NULL
  UNION ALL SELECT sku, title, 2 FROM public.category_skus WHERE title IS NOT NULL
  UNION ALL SELECT sku, product_title, 3 FROM public.daily_traffic WHERE product_title IS NOT NULL AND sku IS NOT NULL
) t GROUP BY sku;
