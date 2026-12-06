// Best Buy seller reviews (Mirakl evaluations) -> cs.bb_evaluations — Davinder 2026-12-06, for the Reviews Agent.
// Mirakl has no "list my evaluations" call for sellers, so we ask per order: OR51 GET /api/orders/{id}/evaluation
// (404 = no review). Every 6 h (slow lane), up to EVAL_MAX orders per run:
//   - orders shipped/received since 2026-01-01 never checked (one-time history, newest first),
//   - orders without a review re-checked every 12 h while < 60 days old (Best Buy asks ~1-3 weeks after delivery),
//   - orders with a review re-checked every 3 days (edits, seller reply, removal).
// Never touches the recovery_* fields the agents keep. A review that disappears gets gone_at (and counts as removed
// when a removal was requested). A new review at 3 stars or less leaves a NOTE in the order journal.
import { db, setCursor, setError } from "../db.js";
import { miraklGet } from "../lib/mirakl.js";

const SOURCE = "bb_evaluations";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function run(args: string[]) {
  const pool = db(), dry = args.includes("--dry");
  const max = Number(process.env.EVAL_MAX ?? 1000);
  const only = args.find((a) => a.startsWith("--only="))?.split("=")[1]?.split(",");
  const stats = { checked: 0, found: 0, new_reviews: 0, new_bad: 0, updated: 0, gone: 0, none: 0, not_found: 0, empty_200: 0, errors: 0 };
  const wlog = (event: string, detail: string) => pool.query(`INSERT INTO finance.worker_log (event, detail) VALUES ($1,$2)`, [event, detail.slice(0, 1000)]).catch(() => {});
  let sampled = false;
  // Shop-level count from A01, to check the per-order results add up.
  try {
    const acct = await miraklGet(`/account`, {});
    await wlog("bb_evaluations account", JSON.stringify({ evaluations_count: acct?.evaluations_count, grade: acct?.grade }));
  } catch (e: any) { await wlog("bb_evaluations account FAILED", String(e?.message ?? e)); }
  try {
    const orders: string[] = only ?? (await pool.query(
      `SELECT o.order_id
       FROM public.orders o
       LEFT JOIN cs.bb_evaluation_checks c ON c.order_id = o.order_id
       WHERE o.status IN ('SHIPPED','RECEIVED','CLOSED','REFUNDED','INCIDENT_OPEN','INCIDENT_CLOSED')
         AND o.order_date >= '2026-01-01'
         AND ((c.order_id IS NULL)
              OR (NOT c.has_evaluation AND o.order_date > now() - interval '60 days' AND c.last_checked_at < now() - interval '12 hours')
              OR (c.has_evaluation AND o.order_date > now() - interval '120 days' AND c.last_checked_at < now() - interval '3 days'))
       ORDER BY c.last_checked_at NULLS FIRST, o.order_date DESC
       LIMIT $1`, [max])).rows.map((r) => r.order_id);

    for (const id of orders) {
      stats.checked++;
      let ev: any = null, err: string | null = null;
      try {
        ev = await miraklGet(`/orders/${encodeURIComponent(id)}/evaluation`, {});
      } catch (e: any) {
        const m = String(e?.message ?? e);
        if (/ 404/.test(m)) { ev = null; stats.not_found++; if (stats.not_found <= 2) await wlog("bb_evaluations sample 404", `${id} ${m}`); } else { err = m.slice(0, 300); stats.errors++; }
      }
      if (ev && ev.grade == null) {
        stats.empty_200++;
        if (!sampled) { sampled = true; await wlog("bb_evaluations sample 200 without grade", `${id} ${JSON.stringify(ev).slice(0, 800)}`); }
      }
      await sleep(250);
      if (dry) { console.log(`bb_evaluations dry ${id}`, err ?? (ev ? `${ev.grade}★ ${String(ev.comment ?? "").slice(0, 80)}` : "none")); continue; }
      if (err) {
        await pool.query(`INSERT INTO cs.bb_evaluation_checks (order_id, last_checked_at, has_evaluation, last_error)
          VALUES ($1, now(), false, $2) ON CONFLICT (order_id) DO UPDATE SET last_checked_at = now(), last_error = $2`, [id, err]);
        continue;
      }
      if (!ev || ev.grade == null) {
        stats.none++;
        // A review we had is gone: removed by Best Buy or the customer.
        const g = await pool.query(
          `UPDATE cs.bb_evaluations SET gone_at = now(),
             removed_confirmed_at = CASE WHEN removal_requested_at IS NOT NULL OR consent_at IS NOT NULL THEN now() ELSE removed_confirmed_at END,
             recovery_status = CASE WHEN recovery_status IN ('removal_requested','consent_given','removal_asked') THEN 'removed' ELSE recovery_status END,
             recovery_updated_at = now(), recovery_updated_by = 'system'
           WHERE order_id = $1 AND gone_at IS NULL RETURNING grade`, [id]);
        if (g.rowCount) {
          stats.gone++;
          await pool.query(`SELECT ops.add_entry(p_order_id => $1, p_agent => 'system', p_entry_type => 'NOTE',
            p_summary => $2)`, [id, `Best Buy review (${g.rows[0].grade}★) no longer shows: removed`]).catch(() => {});
        }
        await pool.query(`INSERT INTO cs.bb_evaluation_checks (order_id, last_checked_at, has_evaluation, last_error)
          VALUES ($1, now(), false, NULL) ON CONFLICT (order_id) DO UPDATE SET last_checked_at = now(), has_evaluation = false, last_error = NULL`, [id]);
        continue;
      }
      stats.found++;
      const grade = Number(ev.grade);
      const name = [ev.customer_firstname, ev.customer_lastname].filter(Boolean).join(" ") || null;
      const r = await pool.query(
        `INSERT INTO cs.bb_evaluations (order_id, grade, comment, eval_date, last_updated_date, visible, assessments, reply,
                                        customer_id, customer_name, raw, first_seen_at, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now(), now())
         ON CONFLICT (order_id) DO UPDATE SET grade = EXCLUDED.grade, comment = EXCLUDED.comment,
           last_updated_date = EXCLUDED.last_updated_date, visible = EXCLUDED.visible, assessments = EXCLUDED.assessments,
           reply = EXCLUDED.reply, raw = EXCLUDED.raw, synced_at = now(), gone_at = NULL
         RETURNING (xmax = 0) AS inserted`,
        [id, grade, ev.comment ?? null, ev.date ?? ev.date_created ?? null, ev.last_updated_date ?? null,
         ev.visible ?? null, JSON.stringify(ev.assessments ?? []), ev.reply ? JSON.stringify(ev.reply) : null,
         ev.customer_id ?? null, name, JSON.stringify(ev)]);
      if (r.rows[0]?.inserted) {
        stats.new_reviews++;
        if (grade <= 3) {
          stats.new_bad++;
          await pool.query(`SELECT ops.add_entry(p_order_id => $1, p_agent => 'system', p_entry_type => 'NOTE',
              p_summary => $2, p_next_action => 'Reviews Agent: work this review', p_owner => 'reviews_agent')`,
            [id, `New Best Buy review ${grade}★: "${String(ev.comment ?? "(no comment)").slice(0, 200)}"`]).catch((e) =>
              console.log(`bb_evaluations journal ${id}: ${e?.message ?? e}`));
        }
      } else stats.updated++;
      await pool.query(`INSERT INTO cs.bb_evaluation_checks (order_id, last_checked_at, has_evaluation, last_error)
        VALUES ($1, now(), true, NULL) ON CONFLICT (order_id) DO UPDATE SET last_checked_at = now(), has_evaluation = true, last_error = NULL`, [id]);
    }
    console.log("bb_evaluations", stats);
    await wlog("bb_evaluations stats", JSON.stringify(stats));
    if (!dry) await setCursor(SOURCE, new Date().toISOString());
    if (stats.errors && stats.errors === stats.checked && stats.checked > 5) throw new Error(`every OR51 call failed (${stats.errors})`);
  } catch (e: any) {
    await setError(SOURCE, String(e?.message ?? e));
    throw e;
  }
}
