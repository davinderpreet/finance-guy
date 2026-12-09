// Always-on worker: runs every job on its own interval, forever. Railway start command: `npm start`.
// One-off runs still work: `node dist/src/run.js mirakl_sync --probe` (Railway shell or a temporary start command).
import { closeDb, db } from "./db.js";
import { startWeb } from "./web.js";

startWeb();

// Safety net: a stray rejected promise or exception is logged, never allowed to kill the always-on worker.
// Worker log in the database (finance.worker_log) so problems are visible without Railway access.
const wlog = (event: string, detail?: string) =>
  db().query(`INSERT INTO finance.worker_log (event, detail) VALUES ($1, $2)`, [event, detail?.slice(0, 1000) ?? null]).catch(() => {});
process.on("unhandledRejection", (e: any) => { console.error(`[${new Date().toISOString()}] unhandledRejection:`, e?.message ?? e); void wlog("unhandledRejection", String(e?.stack ?? e)); });
process.on("uncaughtException", (e: any) => { console.error(`[${new Date().toISOString()}] uncaughtException:`, e?.message ?? e); void wlog("uncaughtException", String(e?.stack ?? e)); });
process.on("exit", (code) => console.error(`exit ${code}`));
void wlog("boot", `pid ${process.pid} node ${process.version}`);
setInterval(() => { void wlog("heartbeat", `running: ${[...running].join(",")} rss ${Math.round(process.memoryUsage().rss / 1e6)}MB`); }, 5 * 60_000);

console.log(`Finance Guy starting ${new Date().toISOString()} node ${process.version} pause=${process.env.PAUSE_JOBS ?? ""} boot="${process.env.RUN_ON_BOOT ?? ""}"`);
try {
  const r = await db().query("select now() as t, current_database() as d");
  console.log(`db ok: ${r.rows[0].d} @ ${r.rows[0].t.toISOString()}`);
} catch (e: any) {
  console.error(`db connect FAILED: ${e?.message ?? e}`);
}

type Job = { name: string; everyMin: number; load: () => Promise<{ run: (args: string[]) => Promise<void> }> };

const JOBS: Job[] = [
  { name: "mirakl_sync", everyMin: 60, load: () => import("./jobs/mirakl_sync.js") },
  { name: "amazon_gmail", everyMin: 60, load: () => import("./jobs/amazon_gmail.js") },
  { name: "stallion_sync", everyMin: 60, load: () => import("./jobs/stallion_sync.js") },
  { name: "label_watch", everyMin: 60, load: () => import("./jobs/label_watch.js") },
  { name: "matcher", everyMin: 60, load: () => import("./jobs/matcher.js") },
  { name: "uline_sync", everyMin: 1440, load: () => import("./jobs/uline_sync.js") },
  { name: "packaging_cost", everyMin: 60, load: () => import("./jobs/packaging_cost.js") },
  { name: "stock_cost", everyMin: 60, load: () => import("./jobs/stock_cost.js") },
  { name: "bb_transactions", everyMin: 60, load: () => import("./jobs/bb_transactions.js") },
  { name: "stallion_gmail", everyMin: 60, load: () => import("./jobs/stallion_gmail.js") },
  { name: "bb_evaluations", everyMin: 360, load: () => import("./jobs/bb_evaluations.js") },
];

const running = new Set<string>();
// Every-minute jobs: only log to worker_log when slow or failed, never start/ok each minute.
const QUIET = new Set(["ship_queue", "task_pings"]);

async function tick(job: Job) {
  if (running.has(job.name)) return; // never overlap the same job
  running.add(job.name);
  const t0 = Date.now();
  if (!QUIET.has(job.name)) void wlog(`start ${job.name}`);
  try {
    await (await job.load()).run([]);
    console.log(`[${new Date().toISOString()}] ${job.name} ok ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (!QUIET.has(job.name) || Date.now() - t0 > 30_000) void wlog(`ok ${job.name}`, `${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e: any) {
    console.error(`[${new Date().toISOString()}] ${job.name} FAILED:`, e?.message ?? e);
    void wlog(`FAILED ${job.name}`, String(e?.message ?? e));
  } finally {
    running.delete(job.name);
  }
}

// Optional one-shot on boot, e.g. RUN_ON_BOOT="mirakl_sync --probe" to read raw JSON in Railway logs.
const boot = process.env.RUN_ON_BOOT?.trim();
if (boot) {
  const [name, ...args] = boot.split(/\s+/);
  const job = JOBS.find((j) => j.name === name);
  console.log(`boot run: ${boot}`);
  if (job) await (await job.load()).run(args).then(() => console.log("boot run done")).catch((e) => console.error("boot run failed:", e));
  else console.log(`boot run: unknown job ${name}`);
}

if (process.env.PAUSE_JOBS === "1") {
  console.log("PAUSE_JOBS=1 → scheduled jobs paused (boot command only). Remove the variable to start the schedule.");
  setInterval(() => {}, 1 << 30); // stay alive so Railway logs remain readable
} else {
  start();
}

function start() {
// Ops Lead Telegram bot (read-only, step 1): own long-poll loop + morning standup check. Off if no TELEGRAM_BOT_TOKEN.
void import("./jobs/ops_lead.js").then((m) => m.startOpsLead()).catch((e) => void wlog("ops_lead start FAILED", String(e?.message ?? e)));
console.log(`Finance Guy worker up: ${JOBS.map((j) => `${j.name}/${j.everyMin}m`).join(", ")}`);
// Two lanes so a long Gmail backfill never blocks costing. Each lane runs its jobs in order, hourly;
// tick() skips a job that is still running from the previous hour.
const SLOW = new Set(["label_watch", "amazon_gmail", "uline_sync", "bb_transactions", "stallion_gmail", "bb_evaluations"]);
const lane = (jobs: Job[]) => async () => { for (const job of jobs) await tick(job); };
const main = lane(JOBS.filter((j) => !SLOW.has(j.name)));
const slow = lane(JOBS.filter((j) => SLOW.has(j.name)));
void main(); void slow();
setInterval(() => { void main(); void slow(); }, 60 * 60_000);
// Ship queue: every minute (cheap when empty). Only processes rows someone inserted into finance.ship_requests.
// Watchdog: a ship_queue run that takes > 4 min (e.g. a Mirakl 429 back-off) no longer blocks the next runs.
const ship: Job = { name: "ship_queue", everyMin: 1, load: () => import("./jobs/ship_queue.js") };
let shipStarted = 0;
setInterval(() => {
  if (running.has(ship.name) && Date.now() - shipStarted > 4 * 60_000) {
    console.error(`[${new Date().toISOString()}] ship_queue watchdog: previous run stuck > 4 min, starting a new one`);
    running.delete(ship.name);
  }
  if (!running.has(ship.name)) shipStarted = Date.now();
  void tick(ship);
}, 60_000);
// Task pings: every minute, Telegram the owner of a new / reassigned / overdue ops task (migration 036).
const pings: Job = { name: "task_pings", everyMin: 1, load: () => import("./jobs/task_pings.js") };
setInterval(() => void tick(pings), 60_000);
}

for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, async () => { await closeDb(); process.exit(0); });
