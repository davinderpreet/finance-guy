-- 027: Order Journal (Davinder 2026-12-03). One shared, append-only history per order that every agent
-- (Order Manager, CS Agent, Returns Manager, Finance Guy) and Davinder/team read and write, so nobody has to dig
-- into raw tables. Schema `ops` (separate from finance books).
--   ops.journal_page(order)          -> status card + full timeline (auto events from existing data + agent entries)
--   ops.add_entry(order, agent, type, summary, ...) -> one timeline line; updates owner / next action on the card
--   ops.my_queue(agent)              -> orders where that agent owns the next action
--   ops.search_journal(...)          -> find entries across orders
--   ops.add_finding / list_findings / resolve_finding -> problems that affect many orders
--   ops.archive_chat(...)            -> keep a full chat transcript for disputes (not shown on the page)
-- Rules: never update/delete journal rows; a mistake gets a CORRECTION entry.

CREATE SCHEMA IF NOT EXISTS ops;

CREATE TABLE IF NOT EXISTS ops.agents (
  agent        text PRIMARY KEY,
  display      text NOT NULL,
  entry_types  text[] NOT NULL            -- '{*}' = any type
);
INSERT INTO ops.agents (agent, display, entry_types) VALUES
 ('order_manager',   'Order Manager',   '{ACCEPTED,AMAZON_ORDERED,LABEL_BOUGHT,LABEL_VOIDED,DROPPED_OFF,DELAY,RESHIP,ADDRESS_FIXED,HOLD,RELEASE,NOTE,CORRECTION}'),
 ('cs_agent',        'CS Agent',        '{CUSTOMER_CONTACT,PROMISE,ESCALATION,RESOLVED,NOTE,CORRECTION}'),
 ('returns_manager', 'Returns Manager', '{RETURN_REQUESTED,RETURN_RECEIVED,REFUND,RESTOCKED,WRITE_OFF,RESOLVED,NOTE,CORRECTION}'),
 ('finance_guy',     'Finance Guy',     '{COST_CONFIRMED,LOSS_FLAG,NOTE,CORRECTION}'),
 ('davinder',        'Davinder',        '{*}'),
 ('team',            'Team',            '{*}'),
 ('system',          'System',          '{*}')
ON CONFLICT (agent) DO UPDATE SET display = EXCLUDED.display, entry_types = EXCLUDED.entry_types;

CREATE TABLE IF NOT EXISTS ops.order_journal (
  id             bigserial PRIMARY KEY,
  order_id       text NOT NULL,
  channel        text NOT NULL DEFAULT 'bestbuy',          -- bestbuy | shopify | amazon | other
  at             timestamptz NOT NULL DEFAULT now(),
  agent          text NOT NULL REFERENCES ops.agents(agent),
  entry_type     text NOT NULL,
  summary        text NOT NULL,
  amount         numeric(12,2),                             -- + money in, - money out (CAD, pre-tax)
  money_category text CHECK (money_category IN ('shipping','product','refund','fee','other')),
  ref            text,                                      -- tracking #, Amazon #, BB thread, ticket
  next_action    text,
  owner          text,
  due_at         timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_journal_order_idx ON ops.order_journal (order_id, at);
CREATE INDEX IF NOT EXISTS order_journal_at_idx ON ops.order_journal (at);

CREATE TABLE IF NOT EXISTS ops.order_card (
  order_id     text PRIMARY KEY,
  channel      text NOT NULL DEFAULT 'bestbuy',
  owner        text,
  next_action  text,
  due_at       timestamptz,
  open_issues  text,
  closed       boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   text
);

CREATE TABLE IF NOT EXISTS ops.findings (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  agent       text NOT NULL REFERENCES ops.agents(agent),
  title       text NOT NULL,
  detail      text,
  orders      text[],
  skus        text[],
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','handled')),
  owner       text,
  resolved_at timestamptz,
  resolved_by text,
  resolution  text
);

CREATE TABLE IF NOT EXISTS ops.chat_archive (
  id         bigserial PRIMARY KEY,
  order_id   text NOT NULL,
  channel    text,
  thread_ref text,
  transcript text NOT NULL,
  added_by   text NOT NULL REFERENCES ops.agents(agent),
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_archive_order_idx ON ops.chat_archive (order_id);

-- Append-only: block edits/deletes on the journal.
CREATE OR REPLACE FUNCTION ops.no_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'ops.order_journal is append-only: add a CORRECTION entry instead'; END $$;
DROP TRIGGER IF EXISTS order_journal_no_edit ON ops.order_journal;
CREATE TRIGGER order_journal_no_edit BEFORE UPDATE OR DELETE ON ops.order_journal
  FOR EACH ROW EXECUTE FUNCTION ops.no_edit();

------------------------------------------------------------------------------------------------------------
-- add_entry
------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.add_entry(
  p_order_id text, p_agent text, p_entry_type text, p_summary text,
  p_amount numeric DEFAULT NULL, p_money_category text DEFAULT NULL, p_ref text DEFAULT NULL,
  p_next_action text DEFAULT NULL, p_owner text DEFAULT NULL, p_due_at timestamptz DEFAULT NULL,
  p_open_issues text DEFAULT NULL, p_channel text DEFAULT NULL
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_types text[]; v_type text := upper(replace(trim(p_entry_type), ' ', '_'));
  v_channel text; v_id bigint; v_card ops.order_card;
BEGIN
  SELECT entry_types INTO v_types FROM ops.agents WHERE agent = p_agent;
  IF v_types IS NULL THEN
    RAISE EXCEPTION 'unknown agent %. Use one of: order_manager, cs_agent, returns_manager, finance_guy, davinder, team', p_agent;
  END IF;
  IF NOT ('*' = ANY (v_types) OR v_type = ANY (v_types)) THEN
    RAISE EXCEPTION '% cannot write %. Allowed: %', p_agent, v_type, array_to_string(v_types, ', ');
  END IF;
  IF p_order_id IS NULL OR length(trim(p_order_id)) < 3 THEN RAISE EXCEPTION 'order_id is required'; END IF;
  IF p_summary IS NULL OR length(trim(p_summary)) < 10 THEN
    RAISE EXCEPTION 'summary must say what happened (at least 10 characters)';
  END IF;
  IF p_amount IS NOT NULL AND p_money_category IS NULL THEN
    RAISE EXCEPTION 'amount needs money_category: shipping, product, refund, fee or other';
  END IF;
  IF p_owner IS NOT NULL AND p_owner <> '' AND NOT EXISTS (SELECT 1 FROM ops.agents WHERE agent = p_owner) THEN
    RAISE EXCEPTION 'unknown owner %', p_owner;
  END IF;

  v_channel := coalesce(p_channel,
    CASE WHEN p_order_id ILIKE 'SHOPIFY-%' THEN 'shopify'
         WHEN EXISTS (SELECT 1 FROM public.orders WHERE order_id = p_order_id) THEN 'bestbuy'
         ELSE 'other' END);

  INSERT INTO ops.order_journal (order_id, channel, agent, entry_type, summary, amount, money_category, ref, next_action, owner, due_at)
  VALUES (trim(p_order_id), v_channel, p_agent, v_type, trim(p_summary), p_amount, p_money_category, p_ref,
          nullif(p_next_action, ''), nullif(p_owner, ''), p_due_at)
  RETURNING id INTO v_id;

  INSERT INTO ops.order_card (order_id, channel, updated_by) VALUES (trim(p_order_id), v_channel, p_agent)
  ON CONFLICT (order_id) DO NOTHING;
  UPDATE ops.order_card SET
    owner       = CASE WHEN p_owner = '' THEN NULL ELSE coalesce(p_owner, owner) END,
    next_action = CASE WHEN v_type = 'RESOLVED' OR p_next_action = '' THEN NULL ELSE coalesce(p_next_action, next_action) END,
    due_at      = CASE WHEN v_type = 'RESOLVED' OR p_next_action = '' THEN NULL ELSE coalesce(p_due_at, due_at) END,
    open_issues = CASE WHEN v_type = 'RESOLVED' THEN NULL WHEN p_open_issues = '' THEN NULL ELSE coalesce(p_open_issues, open_issues) END,
    closed      = (v_type = 'RESOLVED'),
    updated_at  = now(), updated_by = p_agent
  WHERE order_id = trim(p_order_id)
  RETURNING * INTO v_card;

  RETURN format('logged #%s on %s. Owner: %s. Next: %s%s', v_id, p_order_id,
    coalesce(v_card.owner, '-'), coalesce(v_card.next_action, '-'),
    CASE WHEN v_card.due_at IS NOT NULL THEN ' (due ' || to_char(v_card.due_at AT TIME ZONE 'America/Toronto', 'Mon DD HH24:MI') || ')' ELSE '' END);
END $$;

------------------------------------------------------------------------------------------------------------
-- timeline: agent entries + auto events from orders, Amazon, labels, tracking, refunds, holds, BB messages, CS log
------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.timeline(p_order_id text)
RETURNS TABLE (at timestamptz, who text, entry_type text, amount numeric, summary text)
LANGUAGE sql STABLE AS $$
  -- agent / human entries
  SELECT j.at, a.display, j.entry_type, j.amount,
         j.summary || coalesce(' · ref ' || j.ref, '') ||
         coalesce(' · NEXT: ' || j.next_action, '') || coalesce(' (owner ' || j.owner || ')', '')
  FROM ops.order_journal j JOIN ops.agents a USING (agent) WHERE j.order_id = p_order_id
  UNION ALL  -- Best Buy order lifecycle
  SELECT o.order_date, 'System', 'ORDER_IN', o.total_amount, 'Best Buy order placed' FROM public.orders o WHERE o.order_id = p_order_id
  UNION ALL
  SELECT o.accepted_date, 'System', 'ACCEPTED', NULL, 'Accepted on Best Buy' FROM public.orders o WHERE o.order_id = p_order_id AND o.accepted_date IS NOT NULL
  UNION ALL
  SELECT o.shipped_date, 'System', 'BB_SHIPPED', NULL, 'Marked shipped on Best Buy' FROM public.orders o WHERE o.order_id = p_order_id AND o.shipped_date IS NOT NULL
  UNION ALL  -- Amazon purchases linked to the order
  SELECT a.order_date, 'System', 'AMAZON_ORDERED', NULL,
         'Amazon ' || k.amazon_order_id || ' (Amazon order total $' || coalesce(a.total_charged::text, '?') || ') → ' ||
         CASE WHEN a.ships_to_warehouse THEN 'warehouse' WHEN a.ships_to_warehouse IS FALSE THEN 'customer direct' ELSE '?' END ||
         ' · ' || coalesce(a.status, '?') || CASE WHEN k.issue IS NOT NULL THEN ' · issue ' || k.issue ELSE '' END
  FROM finance.order_links k LEFT JOIN finance.amazon_orders a USING (amazon_order_id)
  WHERE k.bb_order_id = p_order_id AND k.status = 'confirmed'
  UNION ALL  -- Stallion labels (team or API)
  SELECT s.created_at, CASE WHEN q.id IS NOT NULL THEN 'Order Manager (API)' ELSE 'Team (Stallion site)' END,
         CASE WHEN s.is_return THEN 'RETURN_LABEL' ELSE 'LABEL_BOUGHT' END, -s.total_cost,
         coalesce(t.carrier, '') || ' ' || s.tracking_number ||
         CASE WHEN q.reship THEN ' · RESHIP' ELSE '' END ||
         ' · Stallion: ' || coalesce(t.status, s.raw->>'status', '?')
  FROM finance.shipping_labels s
  LEFT JOIN finance.label_tracking t USING (stallion_shipment_id)
  LEFT JOIN LATERAL (SELECT r.id, r.reship FROM finance.ship_requests r WHERE r.tracking_number = s.tracking_number AND r.action = 'buy' LIMIT 1) q ON true
  WHERE s.bb_order_id = p_order_id AND s.tracking_number IS NOT NULL
  UNION ALL  -- API labels not yet synced from Stallion billing (e.g. Shopify / manual)
  SELECT r.updated_at, 'Order Manager (API)', 'LABEL_BOUGHT', -r.total,
         coalesce(r.service_name, '') || ' ' || r.tracking_number || CASE WHEN r.reship THEN ' · RESHIP' ELSE '' END
  FROM finance.ship_requests r
  WHERE r.order_id = p_order_id AND r.action = 'buy' AND r.tracking_number IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM finance.shipping_labels s WHERE s.tracking_number = r.tracking_number AND s.bb_order_id = p_order_id)
  UNION ALL
  SELECT r.updated_at, 'Order Manager (API)', 'LABEL_VOIDED', NULL, 'Voided ' || coalesce(r.tracking_number, r.stallion_shipment_id)
  FROM finance.ship_requests r WHERE r.order_id = p_order_id AND r.action = 'void' AND r.status = 'voided'
  UNION ALL  -- carrier progress
  SELECT t.first_moved_at, 'System', 'CARRIER_HAS_IT', NULL, t.tracking_number || ' seen moving (dropped off / with carrier)'
  FROM finance.label_tracking t WHERE t.bb_order_id = p_order_id AND t.first_moved_at IS NOT NULL AND t.status <> 'voided'
  UNION ALL
  SELECT t.delivered_at, 'System', 'DELIVERED', NULL, t.tracking_number || ' delivered'
  FROM finance.label_tracking t WHERE t.bb_order_id = p_order_id AND t.delivered_at IS NOT NULL
  UNION ALL  -- money events that matter to the story
  SELECT c.event_date, 'System',
         CASE c.event_type WHEN 'customer_refund' THEN 'REFUND' WHEN 'amazon_refund' THEN 'AMAZON_REFUND'
              WHEN 'restock_credit' THEN 'RESTOCKED' WHEN 'label_adjustment' THEN 'CARRIER_ADJUSTMENT' END,
         c.amount, coalesce(c.note, c.event_type)
  FROM finance.cost_events c
  WHERE c.order_id = p_order_id AND c.event_type IN ('customer_refund','amazon_refund','restock_credit','label_adjustment') AND c.amount <> 0
  UNION ALL  -- holds
  SELECT h.created_at, 'System', 'HOLD', NULL, coalesce(h.kind || ': ' || h.reason, h.kind) FROM finance.order_holds h WHERE h.order_id = p_order_id
  UNION ALL
  SELECT h.released_at, 'System', 'RELEASE', NULL, 'Hold released' FROM finance.order_holds h WHERE h.order_id = p_order_id AND h.released_at IS NOT NULL
  UNION ALL  -- Best Buy customer messages (synced by the CS system)
  SELECT m.date_created,
         CASE m.sender_type WHEN 'CUSTOMER' THEN 'Customer' WHEN 'SHOP' THEN 'LDAS reply' ELSE 'Best Buy operator' END,
         'MESSAGE', NULL,
         left(regexp_replace(regexp_replace(coalesce(m.body, ''), '<[^>]+>', ' ', 'g'), '\s+', ' ', 'g'), 220) || CASE WHEN length(m.body) > 220 THEN '…' ELSE '' END
  FROM cs.bb_messages m WHERE m.order_id = p_order_id
  UNION ALL  -- legacy CS case log
  SELECT l.created_at, 'CS (' || l.actor || ')', upper(l.entry_type), NULL, left(l.content, 300)
  FROM cs.case_log l WHERE l.order_id = p_order_id
$$;

------------------------------------------------------------------------------------------------------------
-- journal_page: the one thing agents read
------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.journal_page(p_order_id text) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  o record; c ops.order_card; m record; r record;
  v_out text := ''; v_items text; v_route text; v_labels text; v_followups text; v_threads text; v_holds text;
  v_req record; v_has_order boolean; v_has_req boolean; v_has_card boolean;
BEGIN
  SELECT * INTO o FROM public.orders WHERE order_id = p_order_id; v_has_order := FOUND;
  SELECT * INTO c FROM ops.order_card WHERE order_id = p_order_id; v_has_card := FOUND;
  SELECT * INTO v_req FROM finance.ship_requests WHERE order_id = p_order_id AND ship_to IS NOT NULL ORDER BY id DESC LIMIT 1; v_has_req := FOUND;
  IF NOT v_has_order AND NOT v_has_card AND NOT v_has_req AND NOT EXISTS (SELECT 1 FROM ops.order_journal WHERE order_id = p_order_id) THEN
    RETURN 'No order ' || p_order_id || ' found (check the number; Best Buy ids look like 269321523-A, Shopify like SHOPIFY-3266).';
  END IF;

  -- items (Best Buy lines, else finance lines, else the ship request)
  SELECT string_agg(x.sku || ' ×' || x.quantity || ' ' || left(coalesce(t.title, ''), 60), ' + ')
    INTO v_items
  FROM (SELECT sku, quantity FROM public.order_items WHERE order_id = p_order_id
        UNION ALL SELECT sku, quantity FROM finance.order_lines l WHERE l.order_id = p_order_id
          AND NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id = p_order_id)) x
  LEFT JOIN finance.v_sku_titles t ON t.sku = x.sku;
  IF v_items IS NULL AND v_has_req THEN
    SELECT string_agg(coalesce(e->>'title', e->>'sku') || ' ×' || coalesce(e->>'quantity', '1'), ' + ') INTO v_items
    FROM jsonb_array_elements(v_req.ship_lines) e;
  END IF;

  -- route
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM finance.order_links k JOIN finance.amazon_orders a USING (amazon_order_id)
                 WHERE k.bb_order_id = p_order_id AND k.status = 'confirmed' AND a.ships_to_warehouse IS FALSE) THEN 'Amazon → customer direct'
    WHEN EXISTS (SELECT 1 FROM finance.order_links k WHERE k.bb_order_id = p_order_id AND k.status = 'confirmed') THEN 'Amazon → warehouse → customer'
    WHEN NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id = p_order_id AND NOT EXISTS (SELECT 1 FROM finance.sku_landed_cost s WHERE s.sku = i.sku))
         AND EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id = p_order_id) THEN 'Own stock (warehouse)'
    ELSE 'Not sourced yet / unknown' END INTO v_route;

  -- labels
  SELECT string_agg(s.tracking_number || ' (' || coalesce(t.carrier, '?') || ', $' || s.total_cost || ', ' || coalesce(t.status, s.raw->>'status', '?') ||
                    CASE WHEN s.is_return THEN ', RETURN' ELSE '' END || ')', '; ' ORDER BY s.created_at)
    INTO v_labels
  FROM finance.shipping_labels s LEFT JOIN finance.label_tracking t USING (stallion_shipment_id)
  WHERE s.bb_order_id = p_order_id;
  IF v_labels IS NULL THEN
    SELECT string_agg(sr.tracking_number || ' (' || coalesce(sr.service_name, '?') || ', $' || sr.total || ')', '; ') INTO v_labels
    FROM finance.ship_requests sr WHERE sr.order_id = p_order_id AND sr.action = 'buy' AND sr.tracking_number IS NOT NULL;
  END IF;

  SELECT string_agg(h.kind || ': ' || coalesce(h.reason, ''), '; ') INTO v_holds FROM finance.order_holds h WHERE h.order_id = p_order_id AND h.released_at IS NULL;
  SELECT string_agg(f.kind || ' – ' || left(f.reason, 90), '; ') INTO v_followups FROM cs.followups f WHERE f.order_id = p_order_id AND f.status = 'open';
  SELECT string_agg('"' || coalesce(t.topic, 'thread') || '" waiting for our reply since ' || to_char(t.shop_reply_needed_since AT TIME ZONE 'America/Toronto', 'Mon DD HH24:MI'), '; ')
    INTO v_threads FROM cs.bb_threads t WHERE t.order_id = p_order_id AND t.shop_reply_needed_since IS NOT NULL AND t.last_sender_type = 'CUSTOMER';

  -- money (pre-tax, CAD)
  SELECT sum(amount) FILTER (WHERE event_type = 'revenue_item') AS sale,
         sum(amount) FILTER (WHERE event_type IN ('commission','commission_refund')) AS fee,
         sum(amount) FILTER (WHERE event_type IN ('amazon_cost','own_stock_cost','amazon_refund','restock_credit')) AS product,
         sum(amount) FILTER (WHERE event_type IN ('label','label_adjustment','return_label')) AS shipping,
         sum(amount) FILTER (WHERE event_type = 'packaging') AS packaging,
         sum(amount) FILTER (WHERE event_type = 'customer_refund') AS refunds,
         sum(amount) AS profit, bool_or(is_estimate) AS est, count(*) AS n
    INTO m FROM finance.cost_events WHERE order_id = p_order_id;

  v_out := 'ORDER ' || p_order_id || ' · ' || coalesce(c.channel, CASE WHEN v_has_order THEN 'bestbuy' WHEN p_order_id ILIKE 'SHOPIFY-%' THEN 'shopify' ELSE 'other' END) ||
           CASE WHEN v_has_order THEN ' · placed ' || to_char(o.order_date AT TIME ZONE 'America/Toronto', 'Mon DD YYYY') || ' · Best Buy status ' || o.status ELSE '' END || E'\n';
  IF v_has_order THEN
    v_out := v_out || 'Customer: ' || coalesce(o.customer_name, '?') || ', ' || coalesce(o.shipping_street_1, '') || coalesce(' ' || o.shipping_street_2, '') || ', ' ||
             coalesce(o.shipping_city, '') || ' ' || coalesce(o.customer_province, '') || ' ' || coalesce(o.shipping_postal_code, '') || E'\n';
  ELSIF v_has_req THEN
    v_out := v_out || 'Customer: ' || coalesce(v_req.ship_to->>'name', '?') || ', ' || coalesce(v_req.ship_to->>'address1', '') || ', ' ||
             coalesce(v_req.ship_to->>'city', '') || ' ' || coalesce(v_req.ship_to->>'province_code', '') || ' ' || coalesce(v_req.ship_to->>'postal_code', '') || E'\n';
  END IF;
  v_out := v_out || 'Items: ' || coalesce(v_items, '?') || E'\n' ||
           'Route: ' || v_route || E'\n' ||
           'Labels: ' || coalesce(v_labels, 'none') || E'\n';
  IF m.n > 0 THEN
    v_out := v_out || 'Money (pre-tax CAD): sale ' || coalesce(m.sale, 0) || ' · BB fee ' || coalesce(m.fee, 0) || ' · product ' || coalesce(m.product, 0) ||
             ' · shipping ' || coalesce(m.shipping, 0) || ' · packaging ' || coalesce(m.packaging, 0) ||
             CASE WHEN m.refunds IS NOT NULL THEN ' · customer refunds ' || m.refunds ELSE '' END ||
             ' · PROFIT ' || coalesce(m.profit, 0) || CASE WHEN m.est THEN ' (contains estimates)' ELSE '' END || E'\n';
  END IF;
  v_out := v_out || 'Owner: ' || coalesce(c.owner, '-') || ' · NEXT: ' || coalesce(c.next_action, '-') ||
           CASE WHEN c.due_at IS NOT NULL THEN ' (due ' || to_char(c.due_at AT TIME ZONE 'America/Toronto', 'Mon DD HH24:MI') ||
                CASE WHEN c.due_at < now() THEN ' – OVERDUE' ELSE '' END || ')' ELSE '' END ||
           CASE WHEN c.closed THEN ' · CLOSED' ELSE '' END || E'\n';
  IF c.open_issues IS NOT NULL THEN v_out := v_out || 'Open issues: ' || c.open_issues || E'\n'; END IF;
  IF v_holds IS NOT NULL THEN v_out := v_out || 'HOLD: ' || v_holds || E'\n'; END IF;
  IF v_threads IS NOT NULL THEN v_out := v_out || 'Customer waiting: ' || v_threads || E'\n'; END IF;
  IF v_followups IS NOT NULL THEN v_out := v_out || 'CS follow-ups open: ' || v_followups || E'\n'; END IF;

  v_out := v_out || E'\nTIMELINE (Toronto time)\n';
  FOR r IN SELECT * FROM ops.timeline(p_order_id) t WHERE t.at IS NOT NULL ORDER BY t.at LOOP
    v_out := v_out || to_char(r.at AT TIME ZONE 'America/Toronto', 'YYYY-MM-DD HH24:MI') || ' · ' || r.who || ' · ' || r.entry_type ||
             CASE WHEN r.amount IS NOT NULL THEN ' · ' || CASE WHEN r.amount >= 0 THEN '+' ELSE '' END || r.amount::text ELSE '' END ||
             ' · ' || coalesce(r.summary, '') || E'\n';
  END LOOP;
  RETURN v_out;
END $$;

------------------------------------------------------------------------------------------------------------
-- queue, search, findings, chat archive
------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.my_queue(p_agent text)
RETURNS TABLE (order_id text, next_action text, due_at timestamptz, overdue boolean, open_issues text, last_update timestamptz, last_by text)
LANGUAGE sql STABLE AS $$
  SELECT c.order_id, c.next_action, c.due_at, coalesce(c.due_at < now(), false), c.open_issues, c.updated_at, c.updated_by
  FROM ops.order_card c WHERE c.owner = p_agent AND NOT c.closed AND c.next_action IS NOT NULL
  ORDER BY c.due_at NULLS LAST, c.updated_at
$$;

CREATE OR REPLACE FUNCTION ops.search_journal(p_text text DEFAULT NULL, p_entry_type text DEFAULT NULL, p_agent text DEFAULT NULL,
                                              p_since timestamptz DEFAULT now() - interval '30 days', p_limit int DEFAULT 100)
RETURNS TABLE (at timestamptz, order_id text, agent text, entry_type text, amount numeric, summary text, ref text)
LANGUAGE sql STABLE AS $$
  SELECT j.at, j.order_id, j.agent, j.entry_type, j.amount, j.summary, j.ref FROM ops.order_journal j
  WHERE j.at >= p_since
    AND (p_text IS NULL OR j.summary ILIKE '%' || p_text || '%' OR j.ref ILIKE '%' || p_text || '%' OR j.order_id ILIKE '%' || p_text || '%')
    AND (p_entry_type IS NULL OR j.entry_type = upper(p_entry_type))
    AND (p_agent IS NULL OR j.agent = p_agent)
  ORDER BY j.at DESC LIMIT p_limit
$$;

CREATE OR REPLACE FUNCTION ops.add_finding(p_agent text, p_title text, p_detail text DEFAULT NULL,
                                           p_orders text[] DEFAULT NULL, p_skus text[] DEFAULT NULL, p_owner text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_id bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ops.agents WHERE agent = p_agent) THEN RAISE EXCEPTION 'unknown agent %', p_agent; END IF;
  IF p_title IS NULL OR length(trim(p_title)) < 8 THEN RAISE EXCEPTION 'title must describe the problem'; END IF;
  INSERT INTO ops.findings (agent, title, detail, orders, skus, owner) VALUES (p_agent, trim(p_title), p_detail, p_orders, p_skus, p_owner)
  RETURNING id INTO v_id;
  RETURN 'finding #' || v_id || ' added';
END $$;

CREATE OR REPLACE FUNCTION ops.list_findings(p_status text DEFAULT 'open')
RETURNS TABLE (id bigint, at timestamptz, agent text, title text, detail text, orders text[], skus text[], owner text, status text, resolution text)
LANGUAGE sql STABLE AS $$
  SELECT f.id, f.at, f.agent, f.title, f.detail, f.orders, f.skus, f.owner, f.status, f.resolution FROM ops.findings f
  WHERE p_status IS NULL OR f.status = p_status ORDER BY f.at DESC
$$;

CREATE OR REPLACE FUNCTION ops.resolve_finding(p_id bigint, p_agent text, p_resolution text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ops.findings SET status = 'handled', resolved_at = now(), resolved_by = p_agent, resolution = p_resolution WHERE id = p_id AND status = 'open';
  IF NOT FOUND THEN RETURN 'finding #' || p_id || ' not open'; END IF;
  RETURN 'finding #' || p_id || ' handled';
END $$;

CREATE OR REPLACE FUNCTION ops.archive_chat(p_order_id text, p_agent text, p_transcript text, p_channel text DEFAULT NULL, p_thread_ref text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_id bigint;
BEGIN
  INSERT INTO ops.chat_archive (order_id, channel, thread_ref, transcript, added_by) VALUES (p_order_id, p_channel, p_thread_ref, p_transcript, p_agent)
  RETURNING id INTO v_id;
  RETURN 'chat #' || v_id || ' archived for ' || p_order_id;
END $$;

CREATE OR REPLACE FUNCTION ops.get_chat(p_order_id text) RETURNS TABLE (at timestamptz, channel text, thread_ref text, added_by text, transcript text)
LANGUAGE sql STABLE AS $$ SELECT ca.at, ca.channel, ca.thread_ref, ca.added_by, ca.transcript FROM ops.chat_archive ca WHERE ca.order_id = p_order_id ORDER BY ca.at $$;
