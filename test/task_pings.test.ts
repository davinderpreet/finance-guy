import { test } from "node:test";
import assert from "node:assert/strict";
import { pingText, type TaskRow } from "../src/jobs/task_pings.js";

const base: TaskRow = {
  id: 33, assignee: "finance_guy", assignee_display: "Finance Guy", created_by: "ops_lead", order_id: "269585483-A",
  title: "Set landed cost for S808177 ($6)", detail: "Blocks the label for 269585483-A.", priority: "urgent",
  status: "open", due_at: new Date("2026-12-06T20:00:00Z"), created_at: new Date("2026-12-06T19:00:00Z"),
};

test("new task ping", () => {
  const t = pingText("assigned", base);
  assert.match(t, /^🆕 🔴 URGENT Task #33 for Finance Guy \(finance_guy\)/);
  assert.match(t, /Order: 269585483-A/);
  assert.match(t, /Due: Dec 6, 3:00 p\.?m\.?/i);
  assert.match(t, /Blocks the label/);
  assert.match(t, /ops\.my_tasks\('finance_guy'\)/);
});

test("reassigned ping names the previous assignee", () => {
  const t = pingText("assigned", { ...base, priority: "normal", prev_assignee: "order_manager" });
  assert.match(t, /^🔁 Task #33 reassigned to Finance Guy \(finance_guy\) \(was order_manager\)/);
});

test("overdue ping has no detail and says how late", () => {
  const t = pingText("overdue", base, new Date("2026-12-06T23:00:00Z"));
  assert.match(t, /^⏰ 🔴 URGENT Task #33 overdue/);
  assert.match(t, /\(3h ago\)/);
  assert.match(t, /Status: open/);
  assert.doesNotMatch(t, /Blocks the label/);
});
