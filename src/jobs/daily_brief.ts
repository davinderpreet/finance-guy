// Daily brief: P&L of the settled day (2 days ago, Toronto), MTD, losers, losing SKUs, unresolved money with team
// actions, cash. Stored in finance.daily_briefs and delivered as a Gmail DRAFT to Davinder (never sent).
// Usage: run daily_brief [--day=YYYY-MM-DD] [--dry] [--no-draft] [--force]
import { db, setCursor, setError } from "../db.js";
import { createDraft } from "../lib/gmail.js";
import { renderBrief, type BriefData } from "../lib/brief.js";

const TO = process.env.BRIEF_TO ?? "davinderpreet3@gmail.com";
const n = (v: any) => Number(v ?? 0);

export async function run(args: string[]) {
  const dry = args.includes("--dry"), noDraft = args.includes("--no-draft");
  const pool = db();
  try {
    const dayArg = args.find((a) => a.startsWith("--day="))?.slice(6);
    const D: string = dayArg ?? (await pool.query(
      `SELECT ((now() AT TIME ZONE 'America/Toronto')::date - 2)::text d`)).rows[0].d;
    const q = (sql: string) => pool.query(sql, [D]).then((r) => r.rows);

    const [day] = await q(`SELECT * FROM finance.v_daily_truth WHERE day = $1::date`);
    const [shares] = await q(`
      WITH m AS (SELECT date_trunc('month', $1::date)::date m,
                        extract(day FROM date_trunc('month', $1::date) + interval '1 month - 1 day')::int dim,
                        least(extract(day FROM (now() AT TIME ZONE 'America/Toronto'))::int,
                              extract(day FROM date_trunc('month', $1::date) + interval '1 month - 1 day')::int) elapsed,
                        date_trunc('month', now() AT TIME ZONE 'America/Toronto')::date = date_trunc('month', $1::date)::date this_month)
      SELECT
        coalesce((SELECT sum(amount) FROM finance.monthly_costs c WHERE c.month = m.m AND category = 'ads'), 0)
          / CASE WHEN this_month THEN elapsed ELSE dim END AS ads_day,
        coalesce((SELECT sum(amount) FROM finance.v_fixed_costs_monthly f WHERE f.month = m.m), 0) / dim AS fixed_day,
        coalesce((SELECT sum(amount) FROM finance.monthly_costs c WHERE c.month = m.m AND category = 'ads'), 0) AS ads_mtd,
        coalesce((SELECT sum(amount) FROM finance.monthly_costs c WHERE c.month = m.m AND category <> 'ads'), 0) AS other_mtd,
        coalesce((SELECT sum(amount) FROM finance.v_fixed_costs_monthly f WHERE f.month = m.m), 0) * extract(day FROM $1::date) / dim AS fixed_mtd
      FROM m`);
    const [mtd] = await q(`SELECT sum(orders) orders, sum(revenue) revenue, sum(verified_profit) vp, sum(unresolved_profit) up
      FROM finance.v_daily_truth WHERE day BETWEEN date_trunc('month', $1::date)::date AND $1::date`);
    const [prev] = await q(`SELECT sum(orders) orders, sum(revenue) revenue, sum(verified_profit) vp FROM finance.v_daily_truth
      WHERE day BETWEEN (date_trunc('month', $1::date) - interval '1 month')::date AND ($1::date - interval '1 month')::date`);
    const losers = await q(`
      SELECT t.order_id, t.revenue, t.product_cost, t.shipping + t.packaging AS shipping, t.refunds, t.profit,
        (SELECT string_agg(l.sku || ' ' || left(coalesce(s.title, ''), 32) || ' x' || l.quantity, ', ')
           FROM finance.v_order_lines l LEFT JOIN finance.v_sku_titles s ON s.sku = l.sku WHERE l.order_id = t.order_id) items
      FROM finance.v_order_truth t WHERE t.day = $1::date AND t.truth = 'verified' AND t.profit < 0 ORDER BY t.profit LIMIT 10`);
    const skuSql = (days: number) => `
      WITH s AS (SELECT l.sku, t.profit FROM finance.v_order_truth t JOIN finance.v_order_lines l USING (order_id)
                 WHERE t.truth = 'verified' AND t.day BETWEEN $1::date - ${days - 1} AND $1::date
                   AND (SELECT count(*) FROM finance.v_order_lines x WHERE x.order_id = t.order_id) = 1)
      SELECT s.sku, left(coalesce(st.title, ''), 40) title, count(*) n, sum(profit) profit, count(*) FILTER (WHERE profit < 0) losing
      FROM s LEFT JOIN finance.v_sku_titles st USING (sku) GROUP BY 1, 2 HAVING sum(profit) < 0 ORDER BY sum(profit) LIMIT 10`;
    const skus7 = await q(skuSql(7)), skus30 = await q(skuSql(30));
    const unresolved = await q(`
      SELECT reason, count(*) n, sum(profit) profit,
             sum(-product_cost) FILTER (WHERE reason = 'refunded, Amazon cost not recovered') owed
      FROM finance.v_order_truth WHERE day BETWEEN '2026-07-01' AND $1::date AND truth IN ('unresolved', 'excluded')
        AND reason <> 'under 2 days old' GROUP BY 1 ORDER BY sum(profit)`);
    const todo = await q(`SELECT order_id, day::text AS day, reason, profit FROM finance.v_order_truth
      WHERE truth IN ('unresolved', 'excluded') AND reason NOT IN ('under 2 days old', 'revenue not synced from Best Buy')
        AND day BETWEEN $1::date - 13 AND $1::date ORDER BY day DESC, profit LIMIT 15`);
    const [cash] = await q(`SELECT
        coalesce(sum(amount) FILTER (WHERE category = 'amazon_purchase'), 0) amazon_out,
        coalesce(sum(amount) FILTER (WHERE category = 'stallion_topup'), 0) stallion_out,
        coalesce(sum(amount) FILTER (WHERE category = 'amazon_refund'), 0) amazon_refund_in
      FROM finance.cash_movements WHERE move_date BETWEEN date_trunc('month', $1::date)::date AND $1::date`);

    const data: BriefData = {
      reportDay: D,
      day: day ? { orders: n(day.orders), revenue: n(day.revenue), verified_orders: n(day.verified_orders),
        verified_profit: n(day.verified_profit), unresolved_orders: n(day.unresolved_orders), unresolved_profit: n(day.unresolved_profit),
        excluded_orders: n(day.excluded_orders), excluded_revenue: n(day.excluded_revenue) } : null,
      adsDay: n(shares.ads_day), fixedDay: n(shares.fixed_day),
      mtd: { orders: n(mtd.orders), revenue: n(mtd.revenue), verified_profit: n(mtd.vp), unresolved_profit: n(mtd.up),
        ads: n(shares.ads_mtd), other: n(shares.other_mtd), fixed: n(shares.fixed_mtd) },
      prev: { orders: n(prev.orders), revenue: n(prev.revenue), verified_profit: n(prev.vp) },
      losers: losers.map((l: any) => ({ order_id: l.order_id, items: l.items ?? "", revenue: n(l.revenue), product_cost: n(l.product_cost),
        shipping: n(l.shipping), refunds: n(l.refunds), profit: n(l.profit) })),
      skus7: skus7.map((s: any) => ({ sku: s.sku, title: s.title, n: n(s.n), profit: n(s.profit), losing: n(s.losing) })),
      skus30: skus30.map((s: any) => ({ sku: s.sku, title: s.title, n: n(s.n), profit: n(s.profit), losing: n(s.losing) })),
      unresolved: unresolved.map((b: any) => ({ reason: b.reason, n: n(b.n), profit: n(b.profit), owed: b.owed == null ? null : n(b.owed) })),
      todo: todo.map((t: any) => ({ order_id: t.order_id, day: t.day, reason: t.reason, profit: n(t.profit) })),
      cash: { amazon_out: n(cash.amazon_out), stallion_out: n(cash.stallion_out), amazon_refund_in: n(cash.amazon_refund_in) },
    };
    const { subject, html } = renderBrief(data);
    console.log("daily_brief", { day: D, subject });
    if (dry) { console.log(html); return; }

    // One draft per day: a re-run updates the stored brief but doesn't pile up drafts (use --force for a new draft).
    const existing = (await pool.query(`SELECT draft_id FROM finance.daily_briefs
      WHERE brief_date = (now() AT TIME ZONE 'America/Toronto')::date AND report_day = $1::date`, [D])).rows[0]?.draft_id;
    const draftId = noDraft || (existing && !args.includes("--force")) ? null : await createDraft(TO, subject, html);
    await pool.query(
      `INSERT INTO finance.daily_briefs (brief_date, report_day, subject, body_html, data, draft_id)
       VALUES ((now() AT TIME ZONE 'America/Toronto')::date, $1, $2, $3, $4, $5)
       ON CONFLICT (brief_date) DO UPDATE SET report_day = EXCLUDED.report_day, subject = EXCLUDED.subject,
         body_html = EXCLUDED.body_html, data = EXCLUDED.data, draft_id = coalesce(EXCLUDED.draft_id, finance.daily_briefs.draft_id), created_at = now()`,
      [D, subject, html, JSON.stringify(data), draftId]);
    await setCursor("daily_brief", new Date().toISOString());
  } catch (e: any) { await setError("daily_brief", String(e?.message ?? e)); throw e; }
}
