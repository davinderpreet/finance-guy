-- 035: Reviews Agent (Davinder 2026-12-06). Best Buy seller reviews come in via the bb_evaluations job (OR51 per order)
-- into cs.bb_evaluations. The agent works bad reviews inside Best Buy's rules (Marketplace Program Policies §6.2, §13):
-- no unsolicited contact asking for feedback, no incentives, removal only via Best Buy for its own criteria or with the
-- customer's free consent after the issue is fixed in a conversation the customer started.

INSERT INTO ops.agents (agent, display, entry_types) VALUES
  ('reviews_agent', 'Reviews Agent', ARRAY['REVIEW_IN','REVIEW_WORKED','CONSENT_ASKED','CONSENT_GIVEN','REMOVAL_REQUESTED','REVIEW_REMOVED','NOTE','CORRECTION'])
ON CONFLICT (agent) DO NOTHING;

-- Move a review through recovery: new → resolving → resolved → removal_asked → consent_given → removal_requested → removed
-- (or declined / not_needed). Stamps the matching date, appends the note, and logs a journal line.
CREATE OR REPLACE FUNCTION ops.update_review(p_order_id text, p_agent text, p_status text, p_note text,
                                             p_next_followup_at timestamptz DEFAULT NULL)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_type text;
BEGIN
  IF length(coalesce(trim(p_note), '')) < 8 THEN RAISE EXCEPTION 'note needed (what happened)'; END IF;
  UPDATE cs.bb_evaluations SET
    recovery_status = p_status,
    issue_resolved_at   = CASE WHEN p_status = 'resolved' THEN coalesce(issue_resolved_at, now()) ELSE issue_resolved_at END,
    removal_asked_at    = CASE WHEN p_status = 'removal_asked' THEN now() ELSE removal_asked_at END,
    consent_at          = CASE WHEN p_status = 'consent_given' THEN now() ELSE consent_at END,
    removal_requested_at= CASE WHEN p_status = 'removal_requested' THEN now() ELSE removal_requested_at END,
    removed_confirmed_at= CASE WHEN p_status = 'removed' THEN coalesce(removed_confirmed_at, now()) ELSE removed_confirmed_at END,
    followup_count      = followup_count + CASE WHEN p_status = 'removal_asked' THEN 1 ELSE 0 END,
    next_followup_at    = p_next_followup_at,
    recovery_notes      = concat_ws(E'\n', recovery_notes, to_char(now() AT TIME ZONE 'America/Toronto', 'YYYY-MM-DD HH24:MI') || ' ' || p_agent || ': ' || trim(p_note)),
    recovery_updated_at = now(), recovery_updated_by = p_agent
  WHERE order_id = p_order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'no review stored for order %', p_order_id; END IF;
  v_type := CASE p_status WHEN 'removal_asked' THEN 'CONSENT_ASKED' WHEN 'consent_given' THEN 'CONSENT_GIVEN'
                          WHEN 'removal_requested' THEN 'REMOVAL_REQUESTED' WHEN 'removed' THEN 'REVIEW_REMOVED'
                          ELSE 'REVIEW_WORKED' END;
  PERFORM ops.add_entry(p_order_id => p_order_id, p_agent => p_agent, p_entry_type => v_type,
                        p_summary => 'Review ' || p_status || ': ' || trim(p_note));
  RETURN 'review ' || p_order_id || ' → ' || p_status;
END $$;

-- Worklist: every review at 3★ or less still visible, with the order story and what to do next.
CREATE OR REPLACE VIEW ops.v_reviews_desk AS
SELECT e.order_id, e.grade, e.comment, (e.eval_date AT TIME ZONE 'America/Toronto')::date AS review_day,
       e.recovery_status, e.next_followup_at, (e.next_followup_at < now()) AS followup_due,
       o.customer_name, o.status AS bb_status,
       (SELECT string_agg(coalesce(left(t.title, 50), l.sku), ' + ') FROM finance.v_order_lines l
          LEFT JOIN finance.v_sku_titles t USING (sku) WHERE l.order_id = e.order_id) AS items,
       EXISTS (SELECT 1 FROM cs.bb_threads th WHERE th.order_id = e.order_id) AS customer_thread_exists,
       (e.reply IS NOT NULL AND e.reply::text NOT IN ('null','{}')) AS has_public_reply,
       CASE e.recovery_status
         WHEN 'new' THEN 'read journal + review; decide: fix in an existing thread / public reply / removal request (Best Buy criteria)'
         WHEN 'resolving' THEN 'finish the fix (task to order_manager or cs_agent)'
         WHEN 'resolved' THEN 'customer happy in their thread? one no-strings consent note (Davinder approves wording)'
         WHEN 'removal_asked' THEN 'wait for customer reply; one follow-up max'
         WHEN 'consent_given' THEN 'draft removal request to Best Buy seller support with consent + evidence'
         WHEN 'removal_requested' THEN 'wait for Best Buy; the sync marks it removed when it disappears'
         ELSE 'nothing' END AS next_step
FROM cs.bb_evaluations e
LEFT JOIN public.orders o ON o.order_id = e.order_id
WHERE e.grade <= 3 AND e.gone_at IS NULL AND e.recovery_status NOT IN ('removed','declined','not_needed')
ORDER BY (e.next_followup_at < now()) DESC NULLS LAST, e.eval_date DESC;

-- Before the review: delivered/shipped orders in the last 21 days showing trouble. Fix these before Best Buy's review
-- email reaches the customer (internal only; nobody contacts the customer from this list).
CREATE OR REPLACE VIEW ops.v_review_risk AS
WITH recent AS (
  SELECT o.order_id, o.order_date, o.shipped_date, o.status, o.customer_name
  FROM public.orders o
  WHERE o.status IN ('SHIPPING','SHIPPED','RECEIVED') AND o.order_date > now() - interval '21 days'
)
SELECT r.order_id, r.status, (r.order_date AT TIME ZONE 'America/Toronto')::date AS order_day, r.customer_name,
       concat_ws('; ',
         CASE WHEN th.shop_reply_needed_since IS NOT NULL THEN 'customer waiting for our reply ' || round(extract(epoch FROM now() - th.shop_reply_needed_since)/3600) || 'h' END,
         CASE WHEN r.status = 'SHIPPING' AND r.order_date < now() - interval '3 days' THEN 'not shipped after 3 days' END,
         CASE WHEN lt.status = 'ready' AND lt.label_created_at < now() - interval '24 hours' THEN 'label not dropped off' END,
         CASE WHEN lt.status IN ('processing','in_transit') AND lt.label_created_at < now() - interval '7 days' THEN 'not delivered 7+ days after label' END,
         CASE WHEN EXISTS (SELECT 1 FROM cs.followups f WHERE f.order_id = r.order_id AND f.status = 'open') THEN 'open CS follow-up' END,
         CASE WHEN EXISTS (SELECT 1 FROM finance.order_holds h WHERE h.order_id = r.order_id AND h.released_at IS NULL) THEN 'on hold' END
       ) AS risks
FROM recent r
LEFT JOIN LATERAL (SELECT shop_reply_needed_since FROM cs.bb_threads t WHERE t.order_id = r.order_id ORDER BY shop_reply_needed_since DESC NULLS LAST LIMIT 1) th ON true
LEFT JOIN LATERAL (SELECT status, label_created_at FROM finance.label_tracking t WHERE t.bb_order_id = r.order_id ORDER BY label_created_at DESC LIMIT 1) lt ON true
WHERE NOT EXISTS (SELECT 1 FROM cs.bb_evaluations e WHERE e.order_id = r.order_id);
