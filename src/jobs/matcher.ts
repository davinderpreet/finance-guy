// Piece 3 — link Amazon purchases to Best Buy orders and post product cost to the ledger.
// Order of truth: 1) shop reference (written by mirakl_sync)  2) ship-to last name + city + province (direct-to-customer)
//                 3) title similarity for warehouse orders (suggestion only, never auto-confirmed).
// Product cost = item subtotal + non-recoverable tax (PST/QST); GST/HST is recoverable (ITC) and kept out of P&L.
import { db, setCursor } from "../db.js";

export async function run(args: string[]) {
  const dry = args.includes("--dry");
  const c = await db().connect();
  try {
    await c.query("BEGIN");

    // 2) Direct-to-customer: same last name + city + province, BB order placed 0–96h before the Amazon purchase.
    const nameCity = await c.query(`
      WITH cand AS (
        SELECT ao.amazon_order_id, o.order_id,
               count(*) OVER (PARTITION BY ao.amazon_order_id) AS n
        FROM finance.amazon_orders ao
        JOIN public.orders o
          ON o.order_date BETWEEN ao.order_date - interval '96 hours' AND ao.order_date + interval '1 hour'
         AND o.customer_province = ao.ship_to_province
         AND lower(unaccent(o.shipping_city)) = lower(unaccent(ao.ship_to_city))
         AND lower(o.customer_name) LIKE '%' || lower(ao.ship_to_name)
        WHERE NOT ao.ships_to_warehouse AND ao.ship_to_name IS NOT NULL
          AND o.status NOT IN ('CANCELED','REFUSED','WAITING_DEBIT_PAYMENT')
          AND NOT EXISTS (SELECT 1 FROM finance.order_links l WHERE l.amazon_order_id = ao.amazon_order_id AND l.status <> 'rejected')
      )
      INSERT INTO finance.order_links (bb_order_id, amazon_order_id, method, confidence, status, reviewed_by)
      SELECT order_id, amazon_order_id, 'auto', CASE WHEN n = 1 THEN 0.97 ELSE 0.6 END,
             CASE WHEN n = 1 THEN 'confirmed' ELSE 'suggested' END, 'matcher:name_city'
      FROM cand
      ON CONFLICT (bb_order_id, amazon_order_id) DO NOTHING`);

    // 3) Warehouse purchases with no link: title similarity -> suggestion only.
    const title = await c.query(`
      WITH a AS (
        SELECT ai.amazon_order_id, ao.order_date, ai.quantity,
               regexp_replace(lower(ai.title), '^\\S+\\s+(for\\s+)?', '') AS t
        FROM finance.amazon_order_items ai JOIN finance.amazon_orders ao USING (amazon_order_id)
        WHERE ao.ships_to_warehouse
          AND ao.order_date > now() - interval '30 days'
          AND NOT EXISTS (SELECT 1 FROM finance.order_links l WHERE l.amazon_order_id = ao.amazon_order_id AND l.status <> 'rejected')
      ), cand AS (
        SELECT a.amazon_order_id, o.order_id, similarity(a.t, lower(cs.title)) AS sim,
               row_number() OVER (PARTITION BY a.amazon_order_id ORDER BY similarity(a.t, lower(cs.title)) DESC, a.order_date - o.order_date) AS rk
        FROM a
        JOIN public.orders o ON o.order_date BETWEEN a.order_date - interval '96 hours' AND a.order_date
        JOIN public.order_items i ON i.order_id = o.order_id AND i.quantity = a.quantity
        JOIN public.category_skus cs ON cs.sku = i.sku
        WHERE o.status NOT IN ('CANCELED','REFUSED','WAITING_DEBIT_PAYMENT')
          AND NOT EXISTS (SELECT 1 FROM finance.order_links l WHERE l.bb_order_id = o.order_id AND l.status = 'confirmed')
      )
      INSERT INTO finance.order_links (bb_order_id, amazon_order_id, method, confidence, status, reviewed_by)
      SELECT order_id, amazon_order_id, 'auto', round(least(sim, 0.89)::numeric, 3), 'suggested', 'matcher:title'
      FROM cand WHERE rk = 1 AND sim >= 0.35
      ON CONFLICT (bb_order_id, amazon_order_id) DO NOTHING`);

    // Any Amazon order with a confirmed link is a business purchase.
    await c.query(`UPDATE finance.amazon_orders ao SET is_business = true
                   WHERE NOT is_business AND EXISTS (SELECT 1 FROM finance.order_links l
                     WHERE l.amazon_order_id = ao.amazon_order_id AND l.status = 'confirmed')`);

    // Rule (Davinder 2026-11-28): Black 10K ships from LDAS stock. A BB order whose lines are all always_own_stock
    // SKUs, shipped on a Stallion label, with the Amazon order going to the warehouse -> the typed Amazon # is wrong.
    // Reject the link (stock_cost then posts the landed cost). Amazon-direct buys of Black keep their Amazon cost.
    const ownStockRule = await c.query(`
      UPDATE finance.order_links l SET status = 'rejected', issue = 'own_stock_rule', reviewed_by = 'rule:black_own_stock'
      FROM finance.amazon_orders ao
      WHERE ao.amazon_order_id = l.amazon_order_id AND l.status = 'confirmed' AND ao.ships_to_warehouse IS TRUE
        AND EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.bb_order_id = l.bb_order_id AND NOT s.is_return)
        AND NOT EXISTS (SELECT 1 FROM finance.v_order_lines i WHERE i.order_id = l.bb_order_id
                        AND NOT EXISTS (SELECT 1 FROM finance.sku_landed_cost c WHERE c.sku = i.sku AND c.always_own_stock))`);

    // Amazon # reused: one Amazon order confirmed on several BB orders but with fewer units than those orders need
    // (own-stock lines excluded) -> don't trust the split. Flag every link; the amazon_cost below goes in as unresolved.
    const reused = await c.query(`
      WITH g AS (
        SELECT l.amazon_order_id, count(*) n,
          (SELECT coalesce(sum(a.quantity), 0) FROM finance.amazon_order_items a WHERE a.amazon_order_id = l.amazon_order_id) amz_units,
          sum((SELECT coalesce(sum(i.quantity), 0) FROM finance.v_order_lines i WHERE i.order_id = l.bb_order_id
               AND NOT EXISTS (SELECT 1 FROM finance.sku_landed_cost c WHERE c.sku = i.sku))) bb_units
        FROM finance.order_links l WHERE l.status = 'confirmed' GROUP BY 1)
      UPDATE finance.order_links l
      SET issue = CASE WHEN g.n > 1 AND g.amz_units > 0 AND g.amz_units < g.bb_units THEN 'amazon_reused' END
      FROM g WHERE g.amazon_order_id = l.amazon_order_id AND l.status = 'confirmed'
        AND l.issue IS DISTINCT FROM CASE WHEN g.n > 1 AND g.amz_units > 0 AND g.amz_units < g.bb_units THEN 'amazon_reused' END`);

    // Cost share: an Amazon order linked to several BB orders is split by BB revenue.
    await c.query(`
      WITH rev AS (
        SELECT l.id, l.amazon_order_id,
               coalesce((SELECT sum(amount) FROM finance.cost_events e WHERE e.order_id = l.bb_order_id AND e.event_type = 'revenue_item'), 0) AS r
        FROM finance.order_links l WHERE l.status = 'confirmed'
      ), tot AS (SELECT amazon_order_id, sum(r) s, count(*) n FROM rev GROUP BY 1)
      UPDATE finance.order_links l
      SET cost_share = CASE WHEN tot.n = 1 THEN 1 WHEN tot.s > 0 THEN round(rev.r / tot.s, 4) ELSE round(1.0 / tot.n, 4) END
      FROM rev JOIN tot USING (amazon_order_id)
      WHERE l.id = rev.id AND l.cost_share IS DISTINCT FROM
            CASE WHEN tot.n = 1 THEN 1 WHEN tot.s > 0 THEN round(rev.r / tot.s, 4) ELSE round(1.0 / tot.n, 4) END`);

    // Post amazon_cost for confirmed links (product + non-recoverable tax), zero it for rejected ones.
    const cost = await c.query(`
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, is_estimate, source, source_ref, note)
      SELECT l.bb_order_id, ao.order_date, 'amazon_cost',
             -round((coalesce(ao.pretax_cost, ao.item_subtotal + ao.shipping_charged) + coalesce(ao.tax_nonrecoverable, 0)) * l.cost_share, 2),
             coalesce(ao.tax_check IN ('extra_charge','unknown_province','unchecked'), false) OR coalesce(l.issue = 'amazon_reused', false), 'gmail_amazon', ao.amazon_order_id,
             'amazon ' || ao.amazon_order_id || ' via ' || l.method ||
               CASE WHEN coalesce(ao.tax_nonrecoverable,0) > 0 THEN ' incl. PST/QST ' || ao.tax_nonrecoverable ELSE '' END ||
               CASE WHEN coalesce(ao.discount,0) > 0 THEN ' after Amazon discount ' || ao.discount ELSE '' END ||
               CASE WHEN l.issue = 'amazon_reused' THEN ' | UNRESOLVED: Amazon # used on several BB orders' ELSE '' END
      FROM finance.order_links l JOIN finance.amazon_orders ao USING (amazon_order_id)
      WHERE l.status = 'confirmed'
      ON CONFLICT (order_id, event_type, source, source_ref) DO UPDATE
        SET amount = EXCLUDED.amount, is_estimate = EXCLUDED.is_estimate, note = EXCLUDED.note
      WHERE finance.cost_events.amount IS DISTINCT FROM EXCLUDED.amount
         OR finance.cost_events.is_estimate IS DISTINCT FROM EXCLUDED.is_estimate`);
    await c.query(`
      UPDATE finance.cost_events e SET amount = 0, note = 'link rejected'
      FROM finance.order_links l
      WHERE e.event_type IN ('amazon_cost','amazon_refund') AND e.source = 'gmail_amazon'
        AND e.order_id = l.bb_order_id AND e.source_ref LIKE l.amazon_order_id || '%'
        AND l.status = 'rejected' AND e.amount <> 0`);

    // Amazon refunds on linked orders -> credit back (pre-tax + non-recoverable tax refunded).
    const refunds = await c.query(`
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, source, source_ref, note)
      SELECT l.bb_order_id, r.refund_date, 'amazon_refund',
             round((coalesce(r.refund_pretax, r.amount / 1.13) + coalesce(r.refund_nonrecoverable_tax, 0)) * l.cost_share, 2),
             'gmail_amazon', r.amazon_order_id || ':' || r.source_msg_id, 'amazon refund'
      FROM finance.amazon_refunds r JOIN finance.order_links l ON l.amazon_order_id = r.amazon_order_id AND l.status = 'confirmed'
      ON CONFLICT (order_id, event_type, source, source_ref) DO NOTHING`);

    // Amazon shipped straight to the customer -> no label to buy. Post a $0 label so the order isn't flagged missing_label.
    // Orders with no Stallion label and no direct-ship link stay missing_label (the occasional outside label) for the brief.
    const directShip = await c.query(`
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, source, source_ref, note)
      SELECT DISTINCT ON (l.bb_order_id) l.bb_order_id, ao.order_date, 'label', 0, 'amazon_direct', l.amazon_order_id, 'shipped by Amazon to customer'
      FROM finance.order_links l JOIN finance.amazon_orders ao ON ao.amazon_order_id = l.amazon_order_id
      WHERE l.status = 'confirmed' AND ao.ships_to_warehouse IS FALSE
        AND NOT EXISTS (SELECT 1 FROM finance.cost_events e WHERE e.order_id = l.bb_order_id AND e.event_type = 'label' AND e.source = 'stallion')
      ORDER BY l.bb_order_id, ao.order_date
      ON CONFLICT (order_id, event_type, source, source_ref) DO NOTHING`);

    const summary = (await c.query(`
      SELECT
        (SELECT count(*) FROM finance.order_links WHERE status='confirmed') AS confirmed,
        (SELECT count(*) FROM finance.order_links WHERE status='suggested') AS suggested,
        (SELECT count(*) FROM finance.amazon_orders WHERE is_business AND NOT EXISTS
           (SELECT 1 FROM finance.order_links l WHERE l.amazon_order_id = amazon_orders.amazon_order_id AND l.status <> 'rejected')) AS business_unlinked,
        (SELECT count(*) FROM finance.order_links l WHERE l.status='confirmed'
           AND NOT EXISTS (SELECT 1 FROM finance.amazon_orders ao WHERE ao.amazon_order_id = l.amazon_order_id)) AS links_waiting_for_email`)).rows[0];

    console.log("matcher", { nameCityLinks: nameCity.rowCount, titleSuggestions: title.rowCount,
      costEventsWritten: cost.rowCount, ownStockRule: ownStockRule.rowCount, reusedFlags: reused.rowCount, refundEvents: refunds.rowCount, amazonDirectShip: directShip.rowCount, ...summary });

    if (dry) await c.query("ROLLBACK"); else { await c.query("COMMIT"); await setCursor("matcher", new Date().toISOString()); }
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
