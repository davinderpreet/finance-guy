import { test } from "node:test";
import assert from "node:assert/strict";
import { sqlProblem } from "../src/jobs/ops_lead.js";
import { chunks } from "../src/lib/telegram.js";

test("read-only SQL guard", () => {
  assert.equal(sqlProblem("SELECT * FROM finance.v_daily_truth LIMIT 5"), null);
  assert.equal(sqlProblem("with x as (select 1) select * from x;"), null);
  assert.equal(sqlProblem("SELECT ops.journal_page('268914335-A')"), null);
  assert.equal(sqlProblem("SELECT 'drop table' AS note"), null);
  assert.equal(sqlProblem("SELECT cost_share, is_estimate FROM finance.order_links"), null);
  assert.match(sqlProblem("DELETE FROM finance.cost_events")!, /SELECT/);
  assert.match(sqlProblem("select 1; delete from x")!, /one statement/);
  assert.match(sqlProblem("with d as (delete from x returning *) select * from d")!, /read-only/);
  assert.match(sqlProblem("select ops.add_entry('x','davinder','NOTE','hello world')")!, /read-only/);
  assert.match(sqlProblem("select pg_sleep(100)")!, /read-only/);
});

test("telegram chunks", () => {
  const long = Array.from({ length: 500 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  const c = chunks(long);
  assert.ok(c.length > 1);
  assert.ok(c.every((x) => x.length <= 3900));
  assert.equal(c.join("\n"), long);
});
