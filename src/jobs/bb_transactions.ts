// Best Buy (Mirakl) transaction lines -> finance.bb_transactions (raw). Used to reconcile payouts and find
// fees that are not on the order (subscription, ads, penalties, shipping fees, adjustments).
// TL02: GET /api/sellerpayment/transactions_logs (seek pagination, limit<=2000, max 20/min).
// Fallback for older instances: GET /api/transactions_logs (offset pagination).
// --probe prints the first lines of each endpoint so the field names can be confirmed.
import { db, getCursor, setCursor, setError } from "../db.js";
import { miraklGet } from "../lib/mirakl.js";

const SOURCE = "bb_transactions";
const first = (...v: any[]) => v.find((x) => x !== undefined && x !== null && x !== "");

function map(t: any) {
  return {
    id: String(first(t.id, t.transaction_id, t.transaction_number)),
    type: first(t.type, t.transaction_type) ?? null,
    amount: Number(first(t.amount, t.amount_credited !== undefined ? Number(t.amount_credited ?? 0) - Number(t.amount_debited ?? 0) : undefined, 0)),
    currency: first(t.currency_iso_code, t.currency) ?? null,
    order_id: first(t.entities?.order?.id, t.order_id, t.entities?.order_id) ?? null,
    order_line_id: first(t.entities?.order_line?.id, t.order_line_id) ?? null,
    date_created: first(t.date_created, t.creation_date) ?? null,
    transaction_date: first(t.transaction_date, t.date_created) ?? null,
    payment_state: first(t.payment_state, t.payment_status) ?? null,
    billing_cycle: first(t.accounting_document_id, t.accounting_document_number, t.seller_billing_cycle_id, t.payment_voucher_number) ?? null,
  };
}

export async function run(args: string[]) {
  if (args.includes("--probe")) {
    for (const [path, params] of [
      ["/sellerpayment/transactions_logs", { limit: 5 }],
      ["/transactions_logs", { max: 5 }],
      ["/invoices", { max: 3 }],
    ] as const) {
      try {
        const r = await miraklGet(path, params as any);
        const rows = r.data ?? r.lines ?? r.transactions ?? r.invoices ?? [];
        console.log(`BBTX_PROBE ${path} keys=${Object.keys(r).join(",")} total=${r.total_count ?? "?"} rows=${rows.length}`);
        rows.slice(0, 3).forEach((x: any, i: number) => console.log(`BBTX_PROBE ${path}[${i}] ${JSON.stringify(x).slice(0, 1500)}`));
      } catch (e: any) { console.log(`BBTX_PROBE ${path} ERROR ${String(e?.message ?? e).slice(0, 300)}`); }
    }
    return;
  }

  const pool = db();
  const from = args.includes("--backfill") ? (process.env.BACKFILL_FROM ?? "2026-01-01") : ((await getCursor(SOURCE)) ?? process.env.BACKFILL_FROM ?? "2026-01-01");
  const fromIso = new Date(new Date(from).getTime() - 7 * 864e5).toISOString().replace(/\.\d+Z$/, "Z");   // re-read a week: states change
  let token: string | undefined, n = 0, newest = from;
  const types: Record<string, { n: number; amount: number }> = {};
  try {
    do {
      const r = await miraklGet("/sellerpayment/transactions_logs",
        { limit: 2000, last_updated_from: fromIso, sort: "lastUpdated,ASC", ...(token ? { page_token: token } : {}) } as any);
      const rows: any[] = r.data ?? [];
      for (const raw of rows) {
        const t = map(raw);
        n++;
        const k = t.type ?? "?"; types[k] = { n: (types[k]?.n ?? 0) + 1, amount: (types[k]?.amount ?? 0) + t.amount };
        const upd = first(raw.last_updated, raw.date_updated, t.date_created);
        if (upd && upd > newest) newest = upd;
        await pool.query(
          `INSERT INTO finance.bb_transactions (id, transaction_type, amount, currency, order_id, order_line_id, date_created, transaction_date, payment_state, billing_cycle, raw)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (id) DO UPDATE SET transaction_type=EXCLUDED.transaction_type, amount=EXCLUDED.amount, payment_state=EXCLUDED.payment_state,
             billing_cycle=EXCLUDED.billing_cycle, raw=EXCLUDED.raw`,
          [t.id, t.type, t.amount, t.currency, t.order_id, t.order_line_id, t.date_created, t.transaction_date, t.payment_state, t.billing_cycle, JSON.stringify(raw)]);
      }
      token = r.next_page_token ?? undefined;
      await setCursor(SOURCE, newest);   // resume point if the worker restarts mid-backfill
      if (token) await new Promise((res) => setTimeout(res, 3_500));   // stay under 20 calls/min
    } while (token);
    // Commission true-up: Mirakl order lines give commission INCL. HST; P&L is pre-tax (HST is an ITC).
    // Post the difference to Best Buy's own ex-tax COMMISSION_FEE (+ refunds) per order.
    const trued = await pool.query(`
      WITH t AS (SELECT order_id, sum(amount) fee, max(date_created) d FROM finance.bb_transactions
                 WHERE order_id IS NOT NULL AND transaction_type IN ('COMMISSION_FEE','REFUND_COMMISSION_FEE') GROUP BY 1),
      ours AS (SELECT order_id, sum(amount) amt FROM finance.cost_events
               WHERE event_type IN ('commission','commission_refund') AND source <> 'bb_ledger' GROUP BY 1)
      INSERT INTO finance.cost_events (order_id, event_date, event_type, amount, is_estimate, source, source_ref, note)
      SELECT t.order_id, t.d, 'commission', round(t.fee - coalesce(o.amt, 0), 2), false, 'bb_ledger', 'trueup',
             'true-up to Best Buy ledger commission (ex-HST)'
      FROM t LEFT JOIN ours o USING (order_id)
      ON CONFLICT (order_id, event_type, source, source_ref) DO UPDATE SET amount = EXCLUDED.amount
      WHERE finance.cost_events.amount IS DISTINCT FROM EXCLUDED.amount`);
    console.log("commission true-ups", trued.rowCount);

    // Month-level Best Buy costs (Davinder: manual invoices are monthly BB ads). Pre-tax; HST is an ITC.
    await pool.query(`
      INSERT INTO finance.monthly_costs (month, category, amount, source, note)
      SELECT date_trunc('month', transaction_date AT TIME ZONE 'America/Toronto')::date, cat, round(sum(-amount), 2), 'bb_ledger', note
      FROM (SELECT transaction_date, amount,
              CASE WHEN transaction_type = 'MANUAL_INVOICE' THEN 'ads' ELSE 'other' END cat,
              CASE WHEN transaction_type = 'MANUAL_INVOICE' THEN 'Best Buy ads (manual invoices)'
                   ELSE 'Best Buy subscription and manual credits' END note
            FROM finance.bb_transactions
            WHERE transaction_type IN ('MANUAL_INVOICE','MANUAL_CREDIT','SUBSCRIPTION_FEE') AND transaction_date >= '2026-01-01') x
      GROUP BY 1, 2, 5
      ON CONFLICT (month, category, source) DO UPDATE SET amount = EXCLUDED.amount, note = EXCLUDED.note`);

    // IV01 accounting documents (payout statements, manual invoices with their descriptions).
    let offset = 0, docs = 0;
    for (;;) {
      const r = await miraklGet("/invoices", { max: 100, offset, start_date: "2025-12-01T00:00:00Z" } as any);
      const rows: any[] = r.invoices ?? [];
      for (const d of rows) {
        docs++;
        const desc = (d.details ?? []).map((x: any) => `${x.description} (${x.amount_excl_taxes})`).join(" | ");
        const charged = (d.details ?? []).reduce((a: number, x: any) => a + Number(x.amount_excl_taxes ?? 0) + (x.taxes ?? []).reduce((b: number, t: any) => b + Number(t.amount ?? 0), 0), 0);
        await pool.query(
          `INSERT INTO finance.bb_invoices (id, invoice_id, doc_type, issue_date, start_time, end_time, state, amount_transferred, total_charged_incl_tax, description, raw)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (id) DO UPDATE SET state=EXCLUDED.state, amount_transferred=EXCLUDED.amount_transferred, description=EXCLUDED.description, raw=EXCLUDED.raw`,
          [d.id, d.invoice_id ?? null, d.type ?? null, d.issue_date ?? null, d.start_time ?? null, d.end_time ?? null, d.state ?? null,
           d.summary?.amount_transferred ?? null, Math.round(charged * 100) / 100, desc, JSON.stringify(d)]);
      }
      if (rows.length < 100) break;
      offset += 100;
      await new Promise((res) => setTimeout(res, 3_500));
    }
    console.log("bb_transactions", { lines: n, types, accountingDocs: docs });
    await setCursor(SOURCE, newest);
  } catch (e: any) { await setError(SOURCE, String(e?.message ?? e)); throw e; }
}
