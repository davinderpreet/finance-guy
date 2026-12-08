-- 037: Handoff stitch (Davinder 2026-12-08, incident: task #37 for cs_agent sat 35h unseen).
-- 1. Every handoff gets a due time: ops.add_task fills one from priority when the caller leaves it empty
--    (urgent 6h, normal 24h, low 72h). Overdue tasks then reach Davinder through task_pings (migration 036).
-- 2. ops.v_handoffs: open handoffs with acknowledged (status moved past 'open') and overdue flags, so the
--    sender, the scheduled CS runs and the Ops Lead standup can see whether a task landed.
-- Function replace + one view only. No table changes.

CREATE OR REPLACE FUNCTION ops.add_task(p_created_by text, p_assignee text, p_title text, p_detail text DEFAULT NULL::text, p_order_id text DEFAULT NULL::text, p_due_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_priority text DEFAULT 'normal'::text)
 RETURNS text
 LANGUAGE plpgsql
AS $function$
DECLARE v_id bigint; v_due timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ops.agents WHERE agent = p_created_by) THEN RAISE EXCEPTION 'unknown agent %', p_created_by; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.agents WHERE agent = p_assignee) THEN RAISE EXCEPTION 'unknown assignee %', p_assignee; END IF;
  v_due := coalesce(p_due_at, now() + CASE coalesce(p_priority, 'normal')
                                         WHEN 'urgent' THEN interval '6 hours'
                                         WHEN 'low'    THEN interval '72 hours'
                                         ELSE interval '24 hours' END);
  INSERT INTO ops.tasks (created_by, assignee, order_id, title, detail, priority, due_at, updated_by)
  VALUES (p_created_by, p_assignee, nullif(trim(p_order_id), ''), trim(p_title), p_detail, coalesce(p_priority, 'normal'), v_due, p_created_by)
  RETURNING id INTO v_id;
  IF nullif(trim(p_order_id), '') IS NOT NULL THEN
    PERFORM ops.add_entry(p_order_id => trim(p_order_id), p_agent => p_created_by, p_entry_type => 'NOTE', p_summary => 'Task #' || v_id || ' for ' || p_assignee || ': ' || trim(p_title), p_ref => 'task#' || v_id);
  END IF;
  RETURN 'task #' || v_id || ' -> ' || p_assignee || ', due ' || to_char(v_due AT TIME ZONE 'America/Toronto', 'Mon DD HH24:MI') || ' Toronto';
END $function$;

CREATE OR REPLACE VIEW ops.v_handoffs AS
SELECT t.id, t.assignee, t.created_by, t.priority, t.status, t.order_id, t.title, t.due_at,
       t.status <> 'open'                                         AS acknowledged,
       coalesce(t.due_at < now(), false)                          AS overdue,
       round(extract(epoch FROM now() - t.created_at) / 3600)::int AS hours_open,
       t.created_at, t.updated_at, t.updated_by
FROM ops.tasks t
WHERE t.status IN ('open','doing','waiting')
ORDER BY coalesce(t.due_at < now(), false) DESC, (t.priority = 'urgent') DESC, t.due_at NULLS LAST;
