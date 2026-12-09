// Usage: node dist/src/run.js <job> [--dry] [--backfill] [--probe] [--fill-gaps]
import { closeDb } from "./db.js";

const jobs: Record<string, () => Promise<{ run: (args: string[]) => Promise<void> }>> = {
  mirakl_sync: () => import("./jobs/mirakl_sync.js"),
  amazon_gmail: () => import("./jobs/amazon_gmail.js"),
  matcher: () => import("./jobs/matcher.js"),
  stallion_sync: () => import("./jobs/stallion_sync.js"),
  label_watch: () => import("./jobs/label_watch.js"),
  uline_sync: () => import("./jobs/uline_sync.js"),
  packaging_cost: () => import("./jobs/packaging_cost.js"),
  stock_cost: () => import("./jobs/stock_cost.js"),
  bb_transactions: () => import("./jobs/bb_transactions.js"),
  daily_brief: () => import("./jobs/daily_brief.js"),
  ship_queue: () => import("./jobs/ship_queue.js"),
  ops_lead: () => import("./jobs/ops_lead.js"),
  stallion_gmail: () => import("./jobs/stallion_gmail.js"),
  bb_evaluations: () => import("./jobs/bb_evaluations.js"),
  task_pings: () => import("./jobs/task_pings.js"),
};

const [job, ...args] = process.argv.slice(2);
if (!job || !jobs[job]) {
  console.error(`usage: run <${Object.keys(jobs).join("|")}> [--dry] [--backfill] [--probe] [--fill-gaps]`);
  process.exit(1);
}
const t0 = Date.now();
(await jobs[job]()).run(args)
  .then(() => console.log(`${job} done in ${((Date.now() - t0) / 1000).toFixed(1)}s`))
  .catch((e) => { console.error(`${job} failed:`, e); process.exitCode = 1; })
  .finally(closeDb);
