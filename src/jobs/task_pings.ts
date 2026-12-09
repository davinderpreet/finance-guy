// Task pings (Davinder 2026-12-06, migration 036). Runs every minute from the scheduler.
// ops.add_task only inserts a row; this job tells the people behind the assignee on Telegram:
//   - "New task"        when a task is created (or reassigned to someone else)
//   - "Task overdue"    once when its due time passes while still open/doing/waiting
// Recipients: ops.task_ping_routes.user_ids for the assignee, else every telegram_users row with role 'owner'.
// Off: app_settings task_pings = false, or no TELEGRAM_BOT_TOKEN. `npm run job -- task_pings --dry` prints, sends nothing.
import { db } from "../db.js";
import { send, telegramEnabled } from "../lib/telegram.js";

const wlog = (event: string, detail?: string) =>
  db().query(`INSERT INTO finance.worker_log (event, detail) VALUES ($1, $2)`, [event, detail?.slice(0, 1000) ?? null]).catch(() => {});

export type TaskRow = {
  id: number; assignee: string; assignee_display: string | null; created_by: string; order_id: string | null;
  title: string; detail: string | null; priority: string; status: string; due_at: Date | null; created_at: Date;
  prev_assignee?: string | null;
};

const fmtTime = (d: Date) =>
  d.toLocaleString("en-CA", { timeZone: "America/Toronto", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function hoursAgo(d: Date, now: Date) {
  const h = Math.round((now.getTime() - d.getTime()) / 36e5);
  return h < 1 ? "just now" : h < 48 ? `${h}h ago` : `${Math.round(h / 24)} days ago`;
}

/** The Telegram text for one ping. Plain text (no parse_mode) so order ids and SQL never break formatting. */
export function pingText(kind: "assigned" | "overdue", t: TaskRow, now = new Date()): string {
  const who = t.assignee_display ? `${t.assignee_display} (${t.assignee})` : t.assignee;
  const pri = t.priority === "urgent" ? "🔴 URGENT " : "";
  const head = kind === "overdue"
    ? `⏰ ${pri}Task #${t.id} overdue: ${who}`
    : t.prev_assignee
      ? `🔁 ${pri}Task #${t.id} reassigned to ${who} (was ${t.prev_assignee})`
      : `🆕 ${pri}Task #${t.id} for ${who}`;
  const lines = [head, t.title];
  if (t.order_id) lines.push(`Order: ${t.order_id}`);
  if (t.due_at) lines.push(kind === "overdue" ? `Was due: ${fmtTime(t.due_at)} (${hoursAgo(t.due_at, now)})` : `Due: ${fmtTime(t.due_at)}`);
  if (kind === "overdue") lines.push(`Status: ${t.status}`);
  lines.push(`From: ${t.created_by}`);
  if (kind === "assigned" && t.detail?.trim()) {
    const d = t.detail.trim();
    lines.push("", d.length > 600 ? d.slice(0, 600) + "…" : d);
  }
  lines.push("", `Open ${t.assignee_display ?? t.assignee} and run: SELECT * FROM ops.my_tasks('${t.assignee}');`);
  return lines.join("\n");
}

type Recipients = Map<string, { muted: boolean; chats: number[] }>;

async function recipients(): Promise<{ routes: Recipients; owners: number[] }> {
  const users = (await db().query(`SELECT user_id, chat_id, role FROM ops.telegram_users`)).rows;
  const chatOf = new Map<string, number>(users.map((u: any) => [String(u.user_id), Number(u.chat_id)]));
  const owners = users.filter((u: any) => u.role === "owner").map((u: any) => Number(u.chat_id));
  const routes: Recipients = new Map();
  for (const r of (await db().query(`SELECT agent, user_ids, muted FROM ops.task_ping_routes`)).rows) {
    const chats = (r.user_ids ?? []).map((id: any) => chatOf.get(String(id))).filter((c: any): c is number => c != null);
    routes.set(r.agent, { muted: r.muted, chats });
  }
  return { routes, owners };
}

function chatsFor(agent: string, rc: { routes: Recipients; owners: number[] }): number[] {
  const r = rc.routes.get(agent);
  if (r?.muted) return [];
  return [...new Set(r && r.chats.length ? r.chats : rc.owners)];
}

const TASK_COLS = `t.id, t.assignee, a.display AS assignee_display, t.created_by, t.order_id, t.title, t.detail,
  t.priority, t.status, t.due_at, t.created_at`;

export async function run(args: string[]) {
  const dry = args.includes("--dry");
  const s = await db().query(`SELECT key, value FROM finance.app_settings WHERE key IN ('task_pings','task_pings_since')`);
  const on = s.rows.find((r) => r.key === "task_pings")?.value;
  const since = s.rows.find((r) => r.key === "task_pings_since")?.value;
  if (on === false || !since) return;
  if (!dry && !telegramEnabled()) return;

  const rc = await recipients();
  if (!rc.owners.length && !dry) return;

  // New or reassigned: open task whose current assignee has no 'assigned' ping yet. Only tasks created after rollout,
  // or older ones we already pinged for a different assignee (= a reassignment).
  const assigned = (await db().query(
    `SELECT ${TASK_COLS},
       (SELECT p.assignee FROM ops.task_pings p WHERE p.task_id = t.id AND p.kind = 'assigned' ORDER BY p.sent_at DESC LIMIT 1) AS prev_assignee
     FROM ops.tasks t LEFT JOIN ops.agents a ON a.agent = t.assignee
     WHERE t.status IN ('open','doing','waiting')
       AND NOT EXISTS (SELECT 1 FROM ops.task_pings p WHERE p.task_id = t.id AND p.kind = 'assigned' AND p.key = t.assignee)
       AND (t.created_at >= $1::timestamptz OR EXISTS (SELECT 1 FROM ops.task_pings p WHERE p.task_id = t.id AND p.kind = 'assigned'))
     ORDER BY t.id LIMIT 50`, [since])).rows as TaskRow[];

  // Overdue once per (assignee, due time). Only due times after rollout, so the old backlog is not flooded.
  const overdue = (await db().query(
    `SELECT ${TASK_COLS}
     FROM ops.tasks t LEFT JOIN ops.agents a ON a.agent = t.assignee
     WHERE t.status IN ('open','doing','waiting') AND t.due_at < now() AND t.due_at >= $1::timestamptz
       AND NOT EXISTS (SELECT 1 FROM ops.task_pings p WHERE p.task_id = t.id AND p.kind = 'overdue'
                       AND p.key = t.assignee || '|' || to_char(t.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS'))
     ORDER BY t.due_at LIMIT 50`, [since])).rows as TaskRow[];

  const jobs: { kind: "assigned" | "overdue"; key: string; t: TaskRow }[] = [
    ...assigned.map((t) => ({ kind: "assigned" as const, key: t.assignee, t })),
    ...overdue.map((t) => ({ kind: "overdue" as const, key: `${t.assignee}|${t.due_at!.toISOString().slice(0, 19)}`, t })),
  ];

  let sent = 0;
  for (const j of jobs) {
    const chats = chatsFor(j.t.assignee, rc);
    const text = pingText(j.kind, j.t);
    if (dry) { console.log(`--- ${j.kind} -> ${chats.join(",") || "(nobody)"}\n${text}`); continue; }
    // Claim first (unique key) so two workers never double-send; release the claim if Telegram fails.
    const claim = await db().query(
      `INSERT INTO ops.task_pings (task_id, kind, key, assignee, sent_to) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT DO NOTHING RETURNING task_id`, [j.t.id, j.kind, j.key, j.t.assignee, chats]);
    if (!claim.rowCount || !chats.length) continue; // muted / nobody: recorded as handled
    try {
      for (const c of chats) await send(c, text);
      sent++;
    } catch (e: any) {
      await db().query(`DELETE FROM ops.task_pings WHERE task_id=$1 AND kind=$2 AND key=$3`, [j.t.id, j.kind, j.key]);
      void wlog("task_pings send failed", `task #${j.t.id} ${j.kind}: ${e?.message ?? e}`);
    }
  }
  if (sent) void wlog("task_pings", `${sent} sent`);
}
