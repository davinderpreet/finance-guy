-- 029: Ops Lead + tasks (Davinder 2026-12-03). Chat-only org: Davinder talks to Ops Lead; Ops hands work to specialists
-- by creating tasks. A specialist checks ops.my_tasks('<agent>') first thing whenever it is opened, does the work,
-- and closes the task with a result. Tasks tied to an order also leave a NOTE line in that order's journal.

INSERT INTO ops.agents (agent, display, entry_types) VALUES
  ('ops_lead', 'Ops Lead', ARRAY['NOTE','ESCALATION','HOLD','RELEASE','RESOLVED','CORRECTION'])
ON CONFLICT (agent) DO NOTHING;

CREATE TABLE IF NOT EXISTS ops.tasks (
  id          bigserial PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  text NOT NULL REFERENCES ops.agents(agent),
  assignee    text NOT NULL REFERENCES ops.agents(agent),
  order_id    text,
  title       text NOT NULL CHECK (length(title) >= 8),
  detail      text,
  priority    text NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent','normal','low')),
  due_at      timestamptz,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','doing','waiting','done','cancelled')),
  result      text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text REFERENCES ops.agents(agent),
  done_at     timestamptz
);
CREATE INDEX IF NOT EXISTS tasks_open ON ops.tasks (assignee, status) WHERE status IN ('open','doing','waiting');
CREATE INDEX IF NOT EXISTS tasks_order ON ops.tasks (order_id);

-- Create a task. Returns 'task #n -> <assignee>'.
CREATE OR REPLACE FUNCTION ops.add_task(
  p_created_by text, p_assignee text, p_title text,
  p_detail text DEFAULT NULL, p_order_id text DEFAULT NULL, p_due_at timestamptz DEFAULT NULL,
  p_priority text DEFAULT 'normal') RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_id bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ops.agents WHERE agent = p_created_by) THEN RAISE EXCEPTION 'unknown agent %', p_created_by; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.agents WHERE agent = p_assignee) THEN RAISE EXCEPTION 'unknown assignee %', p_assignee; END IF;
  INSERT INTO ops.tasks (created_by, assignee, order_id, title, detail, priority, due_at, updated_by)
  VALUES (p_created_by, p_assignee, nullif(trim(p_order_id), ''), trim(p_title), p_detail, coalesce(p_priority, 'normal'), p_due_at, p_created_by)
  RETURNING id INTO v_id;
  IF nullif(trim(p_order_id), '') IS NOT NULL THEN
    PERFORM ops.add_entry(p_order_id => trim(p_order_id), p_agent => p_created_by, p_entry_type => 'NOTE',
      p_summary => 'Task #' || v_id || ' for ' || p_assignee || ': ' || trim(p_title),
      p_ref => 'task#' || v_id);
  END IF;
  RETURN 'task #' || v_id || ' -> ' || p_assignee;
END $$;

-- Open tasks for one agent: urgent and overdue first.
CREATE OR REPLACE FUNCTION ops.my_tasks(p_agent text)
RETURNS TABLE (id bigint, priority text, status text, order_id text, title text, detail text,
               due_at timestamptz, overdue boolean, from_agent text, created_at timestamptz)
LANGUAGE sql STABLE AS $$
  SELECT t.id, t.priority, t.status, t.order_id, t.title, t.detail, t.due_at,
         coalesce(t.due_at < now(), false), t.created_by, t.created_at
  FROM ops.tasks t
  WHERE t.assignee = p_agent AND t.status IN ('open','doing','waiting')
  ORDER BY (t.priority = 'urgent') DESC, coalesce(t.due_at < now(), false) DESC, t.due_at NULLS LAST, t.created_at
$$;

-- Move a task: doing | waiting | done | cancelled. Only the assignee, the creator, ops_lead or davinder may.
-- done/cancelled need a result line; tasks on an order leave a NOTE in its journal.
CREATE OR REPLACE FUNCTION ops.update_task(p_id bigint, p_agent text, p_status text, p_result text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE t ops.tasks%ROWTYPE;
BEGIN
  SELECT * INTO t FROM ops.tasks WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no task #%', p_id; END IF;
  IF p_agent NOT IN (t.assignee, t.created_by, 'ops_lead', 'davinder') THEN
    RAISE EXCEPTION '% cannot update task #% (assignee %)', p_agent, p_id, t.assignee;
  END IF;
  IF p_status NOT IN ('open','doing','waiting','done','cancelled') THEN RAISE EXCEPTION 'bad status %', p_status; END IF;
  IF p_status IN ('done','cancelled') AND length(coalesce(trim(p_result), '')) < 5 THEN
    RAISE EXCEPTION 'closing a task needs a result (what was done / why cancelled)';
  END IF;
  UPDATE ops.tasks SET status = p_status, result = coalesce(nullif(trim(p_result), ''), result),
         updated_at = now(), updated_by = p_agent,
         done_at = CASE WHEN p_status IN ('done','cancelled') THEN now() ELSE NULL END
  WHERE id = p_id;
  IF t.order_id IS NOT NULL AND p_status IN ('done','cancelled') THEN
    PERFORM ops.add_entry(p_order_id => t.order_id, p_agent => p_agent, p_entry_type => 'NOTE',
      p_summary => 'Task #' || p_id || ' ' || p_status || ': ' || trim(p_result), p_ref => 'task#' || p_id);
  END IF;
  RETURN 'task #' || p_id || ' ' || p_status;
END $$;

-- Ops Lead's board: every open task, grouped view for the standup.
CREATE OR REPLACE VIEW ops.v_open_tasks AS
  SELECT t.id, t.assignee, t.priority, t.status, t.order_id, t.title, t.due_at,
         coalesce(t.due_at < now(), false) AS overdue, t.created_by,
         round(extract(epoch FROM now() - t.created_at) / 3600)::int AS age_hours
  FROM ops.tasks t WHERE t.status IN ('open','doing','waiting')
  ORDER BY t.assignee, (t.priority = 'urgent') DESC, overdue DESC, t.due_at NULLS LAST;
