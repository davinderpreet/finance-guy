-- Davinder 2026-11-28:
-- 1) Black 10K power bank (B09WHPDB6C, S851596) always ships from LDAS stock. A Black-only BB order with a
--    Stallion label keeps its landed cost even when an Amazon # was typed on it (that link is a data-entry error).
-- 2) An Amazon # typed on several BB orders that it can't cover (fewer Amazon units than BB units) is not split:
--    the links are flagged 'amazon_reused', the cost is posted as unresolved, and the brief lists them for the team.
ALTER TABLE finance.sku_landed_cost ADD COLUMN IF NOT EXISTS always_own_stock boolean NOT NULL DEFAULT false;
UPDATE finance.sku_landed_cost SET always_own_stock = true WHERE sku IN ('B09WHPDB6C','S851596');
ALTER TABLE finance.order_links ADD COLUMN IF NOT EXISTS issue varchar;

CREATE OR REPLACE VIEW finance.v_link_issues AS
SELECT l.amazon_order_id, l.bb_order_id, l.issue, l.status, l.cost_share,
       (SELECT string_agg(i.sku || ' x' || i.quantity, ', ') FROM finance.v_order_lines i WHERE i.order_id = l.bb_order_id) bb_lines,
       (SELECT string_agg(left(a.title, 40) || ' x' || a.quantity, ', ') FROM finance.amazon_order_items a WHERE a.amazon_order_id = l.amazon_order_id) amazon_items
FROM finance.order_links l WHERE l.issue IS NOT NULL;
