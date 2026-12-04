// Ops Lead on Telegram — step 1 (Davinder 2026-12-03): READ-ONLY.
// - Long-polls Telegram; answers allowlisted users (ops.telegram_users.allowed) from the journal + Neon via Claude.
// - Unknown users are recorded and told their ID (so Davinder can confirm his), never answered.
// - Morning standup at app_settings 'ops_lead_brief_time' (Toronto) to every allowed owner.
// Nothing here can write business data: every query runs in a READ ONLY transaction, one statement, 20 s cap.
import { db } from "../db.js";
import { runAgent, type Msg, type Tool } from "../lib/anthropic.js";
import { send, telegramEnabled, tg } from "../lib/telegram.js";

const wlog = (event: string, detail?: string) =>
  db().query(`INSERT INTO finance.worker_log (event, detail) VALUES ($1, $2)`, [event, detail?.slice(0, 1000) ?? null]).catch(() => {});

// ---------- read-only SQL ----------
const FORBIDDEN = /\b(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|comment|copy|vacuum|analyze|cluster|reindex|refresh|lock|listen|notify|call|do|set|reset|begin|commit|rollback|savepoint|prepare|execute|deallocate|discard|security|import)\b/i;
const WRITE_FUNCS = /\bops\.(add_entry|add_finding|resolve_finding|archive_chat)\b|\bpg_(sleep|terminate|cancel|read|ls|stat_file)|\bdblink|\blo_/i;

/** Returns an error message if the SQL is not a single read-only SELECT/WITH statement, else null. */
export function sqlProblem(sql: string): string | null {
  const s = sql.trim().replace(/;\s*$/, "");
  if (!s) return "empty query";
  if (s.includes(";")) return "one statement only";
  if (!/^(select|with)\b/i.test(s)) return "only SELECT / WITH queries are allowed";
  const noStrings = s.replace(/'(?:[^']|'')*'/g, "''");
  if (FORBIDDEN.test(noStrings.replace(/^with\b/i, ""))) return "query contains a write/admin keyword (read-only mode)";
  if (WRITE_FUNCS.test(noStrings)) return "that function writes or is not allowed (read-only mode)";
  return null;
}

export async function readOnly(sql: string, maxRows = 200): Promise<string> {
  const bad = sqlProblem(sql);
  if (bad) return `REFUSED: ${bad}`;
  const client = await db().connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '20s'");
    const r = await client.query({ text: sql.trim().replace(/;\s*$/, ""), queryMode: "extended" } as any);
    const rows = r.rows.slice(0, maxRows);
    const more = r.rows.length > maxRows ? `\n(${r.rows.length - maxRows} more rows not shown)` : "";
    return `${r.rows.length} row(s)\n${JSON.stringify(rows, null, 0)}${more}`;
  } catch (e: any) {
    return `SQL ERROR: ${e?.message ?? e}`;
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

const tools: Tool[] = [
  {
    name: "journal_page",
    description: "The full status card + timeline for one order (Best Buy id like 268914335-A, or SHOPIFY-3263). Always use this first for questions about a specific order.",
    input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
    run: async ({ order_id }) => {
      const r = await db().query("SELECT ops.journal_page($1) p", [String(order_id).trim()]);
      return r.rows[0]?.p ?? "no such order";
    },
  },
  {
    name: "sql",
    description: "Run ONE read-only SELECT/WITH query on Neon (Postgres). Returns rows as JSON (max 200). Use LIMIT. Times are timestamptz; convert with AT TIME ZONE 'America/Toronto'.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    run: async ({ query }) => readOnly(String(query)),
  },
];

const SYSTEM = () => `You are the LDAS Ops Lead, Davinder's operations assistant, chatting on Telegram. LDAS sells electronics on Best Buy Canada (Mirakl), Amazon and Shopify (ldas.ca). Now (Toronto): ${new Date().toLocaleString("en-CA", { timeZone: "America/Toronto" })}.

STEP 1 MODE — READ ONLY. You can look things up but cannot buy, void, accept, hold, message customers or change anything. If asked to act, say plainly it is not switched on yet and say exactly what you would do (e.g. "would queue a $7.42 Intelcom label for 269xxx-A"), so Davinder can do it in Claude for now.

STYLE: he reads on a phone, often driving. Short. Lead with the answer. Plain text only (no markdown tables, no ** or #). Use short lines and "•" bullets. Order ids in full. Money in CAD, pre-tax, 2 decimals. Never invent numbers: every figure comes from a tool result. If data is missing or unclear, say so.

WHERE THINGS ARE (Neon, read-only):
• Order story: journal_page('<order>') — status card (route, labels, money, owner/NEXT/due, holds, customer waiting) + timeline. Use it for any single-order question.
• ops.order_journal (order_id, at, agent, entry_type, summary, amount, ref, next_action, owner, due_at); ops.order_card (order_id, owner, next_action, due_at, open_issues, closed); ops.findings (id, title, detail, orders, owner, status); ops.my_queue('<agent>'); ops.search_journal(p_text=>..)
• Best Buy orders: public.orders (order_id, order_date, accepted_date, shipped_date, status, customer_name, shipping_city, customer_province, total_amount) — status values: WAITING_ACCEPTANCE, WAITING_DEBIT_PAYMENT, SHIPPING (accepted, needs shipping), SHIPPED, RECEIVED, CLOSED, CANCELED, REFUSED. public.order_items (order_id, sku, quantity, unit_price). finance.v_sku_titles (sku, title).
• Per-order P&L: finance.v_order_truth (order_id, day, status, fulfilment_route, revenue, commission, product_cost, packaging, shipping, refunds, profit, truth verified|unresolved|excluded, reason). finance.v_order_route (order_id, status, route, has_label, has_amazon, amazon_to_ldas, has_landed_cost, profit, margin_pct, costing_status).
• Daily/monthly: finance.v_daily_truth (day, orders, revenue, verified_profit, unresolved_orders, unresolved_profit) and finance.v_monthly_truth (month, revenue, verified_profit, ads, other_fees, fixed_costs, net_verified). Reporting lag rule: "last N days" ends 2 days ago (today and yesterday are not settled). Never mix unresolved into verified.
• Labels: finance.ship_requests (order_id, action, status, total, carrier, tracking_number, error, created_at, reship); finance.shipping_labels (bb_order_id, tracking_number, total_cost, created_at); finance.label_tracking (bb_order_id, tracking_number, carrier, status ready|processing|in_transit|delivered|voided from Stallion tracking scans, last_event, dropped_off_at, carrier_scan_at, first_moved_at, delivered_at, events). finance.v_dropoff_missing = label 'ready' 24h+ with no scan (not dropped off). finance.v_at_stallion_not_scanned = 'processing' 24h+ since drop-off (at Stallion, carrier hasn't scanned). finance.v_label_timeline = hours label->dropoff->carrier->delivered.
• Ready for a warehouse label = public.orders.status='SHIPPING', no label yet (v_order_route.has_label false), and every line is own stock (finance.sku_landed_cost) or a confirmed Amazon order shipping to the warehouse (amazon_to_ldas). Amazon → customer direct orders never get a label. Check finance.order_holds (released_at IS NULL) — held orders don't ship.
• Amazon: finance.amazon_orders (amazon_order_id, order_date, total_charged, status, ships_to_warehouse), finance.order_links (bb_order_id, amazon_order_id, status, issue), finance.v_link_issues.
• Customer messages: cs.bb_threads (order_id, topic, last_sender_type, shop_reply_needed_since — not null = customer waiting for us), cs.bb_messages (order_id, sender_type, body, date_created).
• Rules: labels $8 max unless Davinder approves; no label until the item is in hand; PO Box ships to "PO BOX n".`;

// ---------- users & history ----------
async function upsertUser(m: any) {
  const u = m.from;
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ");
  const r = await db().query(
    `INSERT INTO ops.telegram_users (user_id, chat_id, name, username) VALUES ($1,$2,$3,$4)
     ON CONFLICT (user_id) DO UPDATE SET chat_id=EXCLUDED.chat_id, name=EXCLUDED.name, username=EXCLUDED.username, last_seen=now()
     RETURNING allowed, role, (xmax = 0) AS is_new`,
    [u.id, m.chat.id, name, u.username ?? null]);
  return { ...r.rows[0], name };
}

async function history(chatId: number): Promise<Msg[]> {
  const r = await db().query(
    `SELECT role, text FROM ops.telegram_messages WHERE chat_id=$1 AND role IN ('user','assistant','brief')
       AND at > now() - interval '12 hours' ORDER BY at DESC LIMIT 12`, [chatId]);
  const msgs: Msg[] = r.rows.reverse().map((x) => ({ role: x.role === "user" ? "user" : "assistant", content: x.text }));
  while (msgs.length && msgs[0]!.role !== "user") msgs.shift(); // API must start with a user turn
  // merge consecutive same-role turns (e.g. a brief followed by an answer)
  return msgs.reduce<Msg[]>((a, m) => {
    const last = a[a.length - 1];
    if (last && last.role === m.role) last.content += "\n\n" + m.content; else a.push({ ...m });
    return a;
  }, []);
}

const logMsg = (chatId: number, userId: number | null, role: string, text: string, meta?: any) =>
  db().query(`INSERT INTO ops.telegram_messages (chat_id, user_id, role, text, meta) VALUES ($1,$2,$3,$4,$5)`,
    [chatId, userId, role, text, meta ? JSON.stringify(meta) : null]);

async function handle(m: any) {
  if (!m?.from || m.from.is_bot) return;
  const chatId = m.chat.id;
  const user = await upsertUser(m);
  const text: string = (m.text ?? m.caption ?? "").trim();

  if (!user.allowed) {
    void wlog("telegram unknown user", `${m.from.id} ${user.name} @${m.from.username ?? ""}: ${text.slice(0, 80)}`);
    await send(chatId, `Hi ${m.from.first_name ?? ""}. This is the LDAS Ops bot — you're not authorised yet.\nYour Telegram ID: ${m.from.id}`);
    return;
  }
  if (!text) { await send(chatId, "Text only for now — voice notes and photos come later."); return; }
  if (text === "/start" || text === "/help") {
    await send(chatId, `Ops Lead here (read-only for now).\nAsk me things like:\n• what's up with 268914335-A?\n• any orders need labels?\n• anything not dropped off / stuck at Stallion?\n• profit last 7 days?\n• customers waiting for a reply?\n/brief — standup now · /id — your ID`);
    return;
  }
  if (text === "/id") { await send(chatId, `Your Telegram ID: ${m.from.id}`); return; }

  await logMsg(chatId, m.from.id, "user", text);
  const typing = setInterval(() => { void tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {}); }, 4500);
  void tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  try {
    const prompt = text === "/brief" ? BRIEF_PROMPT : text;
    const hist = await history(chatId);
    if (text === "/brief") hist[hist.length - 1] = { role: "user", content: prompt };
    const t0 = Date.now();
    const { text: answer, calls } = await runAgent(SYSTEM(), hist, tools);
    clearInterval(typing);
    await send(chatId, answer);
    await logMsg(chatId, null, text === "/brief" ? "brief" : "assistant", answer, { calls, ms: Date.now() - t0 });
  } catch (e: any) {
    clearInterval(typing);
    void wlog("ops_lead error", String(e?.message ?? e));
    await send(chatId, `Something broke on my side: ${String(e?.message ?? e).slice(0, 300)}`);
  }
}

// ---------- morning standup ----------
const BRIEF_PROMPT = `Write the morning standup for Davinder. Check with tools, then report ONLY what needs attention, in this order, skipping empty sections (say "all clear" for a section only if it is one of the first three):
1. Settled day (2 days ago) and month-to-date: verified profit, revenue, orders, unresolved count (v_daily_truth).
2. Best Buy orders waiting for acceptance (count) and accepted orders not yet shipped (status SHIPPING): how many are ready for a warehouse label vs waiting on Amazon vs Amazon-direct; list order ids of the oldest.
3. Labels not dropped off (v_dropoff_missing) and stuck at Stallion (v_at_stallion_not_scanned): counts + order ids.
4. Customers waiting for our reply (cs.bb_threads.shop_reply_needed_since not null): count, oldest first with hours waiting.
5. Overdue journal cards (ops.order_card due_at < now(), not closed) and open findings (ops.findings status='open').
6. Holds still open (finance.order_holds released_at is null).
End with the 1–3 things he should do today. Keep it under 25 lines.`;

let briefRunning = false;
async function maybeBrief() {
  if (briefRunning) return;
  const s = await db().query(`SELECT key, value FROM finance.app_settings WHERE key IN ('ops_lead_brief_time','ops_lead_brief_last')`);
  const at = s.rows.find((r) => r.key === "ops_lead_brief_time")?.value;
  const last = s.rows.find((r) => r.key === "ops_lead_brief_last")?.value;
  if (typeof at !== "string" || !/^\d{1,2}:\d{2}$/.test(at)) return;
  const now = new Date();
  const today = now.toLocaleDateString("en-CA", { timeZone: "America/Toronto" });
  const hm = now.toLocaleTimeString("en-GB", { timeZone: "America/Toronto", hour: "2-digit", minute: "2-digit", hour12: false });
  if (last === today || hm < at.padStart(5, "0")) return;
  const owners = (await db().query(`SELECT user_id, chat_id FROM ops.telegram_users WHERE allowed AND role='owner'`)).rows;
  // Mark first so a crash never spams; nobody allowed yet = nothing to do, try again tomorrow.
  await db().query(`UPDATE finance.app_settings SET value=to_jsonb($1::text), updated_at=now() WHERE key='ops_lead_brief_last'`, [today]);
  if (!owners.length) return;
  briefRunning = true;
  try {
    const { text, calls } = await runAgent(SYSTEM(), [{ role: "user", content: BRIEF_PROMPT }], tools, 14);
    for (const o of owners) {
      await send(Number(o.chat_id), `☀️ Standup ${today}\n\n${text}`);
      await logMsg(Number(o.chat_id), null, "brief", text, { calls });
    }
    void wlog("ops_lead brief sent", `${owners.length} owner(s), ${calls} tool calls`);
  } catch (e: any) {
    void wlog("ops_lead brief FAILED", String(e?.message ?? e));
  } finally {
    briefRunning = false;
  }
}

// ---------- loop ----------
let started = false;
export function startOpsLead() {
  if (started) return;
  if (!telegramEnabled()) { console.log("ops_lead: TELEGRAM_BOT_TOKEN not set — Telegram bot off"); return; }
  started = true;
  void (async () => {
    try {
      const me = await tg("getMe");
      await tg("deleteWebhook", { drop_pending_updates: false }).catch(() => {});
      void wlog("ops_lead up", `@${me.username}`);
      console.log(`ops_lead: Telegram bot @${me.username} polling`);
    } catch (e: any) {
      void wlog("ops_lead getMe FAILED", String(e?.message ?? e));
    }
    let offset = 0;
    for (;;) {
      try {
        const updates: any[] = await tg("getUpdates", { offset, timeout: 25, allowed_updates: ["message"] }, 40_000);
        for (const u of updates) {
          offset = u.update_id + 1;
          await handle(u.message).catch((e) => wlog("ops_lead handle error", String(e?.message ?? e)));
        }
      } catch (e: any) {
        if (!/abort/i.test(String(e?.message))) void wlog("ops_lead poll error", String(e?.message ?? e));
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  })();
  setInterval(() => { void maybeBrief().catch((e) => wlog("ops_lead brief check error", String(e?.message ?? e))); }, 60_000);
}

// `node dist/src/run.js ops_lead` — one-off: send the standup now to all owners.
export async function run(args: string[]) {
  if (args.includes("--brief")) {
    await db().query(`UPDATE finance.app_settings SET value='null'::jsonb WHERE key='ops_lead_brief_last'`);
    await maybeBrief();
  }
}
