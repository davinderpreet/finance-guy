# Finance Guy — LDAS Best Buy P&L agent (build spec)

## Repo layout
```
finance-guy/
  CLAUDE.md
  migrations/            # 001, 002 already applied to Neon prod — never re-run destructively
  src/
    db.ts                # pg pool, DATABASE_URL, search_path=finance,public
    lib/{mirakl,gmail,stallion,claude,ledger}.ts   # ledger.ts = upsertEvent() — the ONLY writer to cost_events
    jobs/{mirakl_sync,amazon_gmail,matcher,stallion_sync,uline_sync,packaging_cost,daily_brief}.ts
    run.ts               # `node dist/run.js <job> [--backfill]`
  web/                   # Next.js app on Vercel: Today, Orders, Review, Setup, Ask
  scripts/check.ts       # acceptance checks
```
Every job: dry-run flag (`--dry`), logs counts in/out, writes finance.sync_state, safe to re-run.

Goal: every Best Buy (Mirakl) order from 2026-01-01 onward gets an exact P&L:
revenue − BB commission − product cost (Amazon purchase or own stock) − packaging (ULINE) − label (Stallion)
± refunds/returns. Daily + monthly P&L and cash flow, fully automatic, exceptions surfaced daily.

Stack: Node.js (TypeScript) on Railway cron, Neon Postgres (project `shy-cherry-59422918`), Claude API for
parsing PDFs/odd emails, Gmail API, Mirakl API, Stallion API v5.

## Locked rules
- Everything lives in schema `finance`. **Never write to `public.*`** (owned by the existing BB sync).
  Schema: `migrations/001_finance_schema.sql` (already applied to prod).
- `finance.cost_events` is the ledger. Sign: + money in, − money out, CAD.
  Idempotent: always `INSERT ... ON CONFLICT (order_id, event_type, source, source_ref) DO UPDATE SET amount=EXCLUDED.amount, is_estimate=EXCLUDED.is_estimate`.
  Corrections = upsert or a new event, never deletes.
- P&L is **pre-tax**. Amazon totals include HST: store `total_charged`, post cost as
  `-(total_charged / (1 + HST_RATE))` (HST_RATE=0.13, env `CLAIMS_ITC=true`; if false, post the full total).
- Ad spend is NOT allocated to orders. It goes to `finance.monthly_costs` (category `ads`) → `v_monthly_pnl`.
- Backfill window: 2026-01-01 → today.
- Reporting lag (Davinder): any "last N days" P&L ends 2 days ago (skip today + yesterday) so Amazon orders, labels and links settle.
- Product cost priority: confirmed Amazon link (actual) > finance.sku_landed_cost (Davinder's own-stock cost) > SKU avg Amazon cost (estimate).
  Returns (Davinder): own-stock item comes back → restock_credit (+product cost); outbound label/packaging stay a loss; return label is a cost.
  Amazon-bought items go back to Amazon on Amazon's prepaid label → amazon_refund credits product cost; our outbound label/packaging stay a loss.
  Colour variants of the 10000mAh LCD bank are Amazon-bought; only Black (B09WHPDB6C, S851596) is own stock at 9.50.
  Black 10K rule (Davinder 2026-11-28): SKUs with `sku_landed_cost.always_own_stock` (B09WHPDB6C, S851596) on a Stallion-labelled
  order always cost landed cost; an Amazon # typed on a Black-only warehouse order is rejected (`issue='own_stock_rule'`).
  Mixed orders (own-stock + Amazon lines): own-stock lines keep landed cost, Amazon order covers the rest.
  Amazon # reused: one Amazon order on several BB orders with fewer units than needed -> never split silently;
  links get `issue='amazon_reused'`, amazon_cost is_estimate=true (unresolved), listed in `finance.v_link_issues` for the brief.
- Truth layer (Davinder 2026-11-29): report from `v_order_truth` / `v_daily_truth` / `v_monthly_truth`, window 2026-07-01 onward.
  Every order is verified | unresolved (with reason) | excluded (unfulfilled, pending). Never mix unresolved into verified totals.
  Monthly net = verified profit − ads − other BB fees − fixed costs (`finance.fixed_costs`, bb_share 0.80).
- Statuses excluded from P&L: CANCELED, REFUSED, WAITING_DEBIT_PAYMENT.
- Read-only on Gmail except adding a label `ldas-pnl/processed` to parsed messages.

## Env
```
DATABASE_URL=            # Neon, finance schema
MIRAKL_BASE_URL= MIRAKL_API_KEY=
GMAIL_CLIENT_ID= GMAIL_CLIENT_SECRET= GMAIL_REFRESH_TOKEN=   # davinderpreet3@gmail.com, scope gmail.modify
STALLION_API_TOKEN=      # Account Settings > API Token; scopes incl. billing:read
STALLION_BASE_URL=https://ship.stallion.ca/api/v5
ANTHROPIC_API_KEY=
HST_RATE=0.13 CLAIMS_ITC=true
BACKFILL_FROM=2026-01-01
```

## Jobs (src/jobs/*, each records to finance.sync_state)

### 1. mirakl_sync (hourly)
- Orders OR11 (updated since cursor): upsert `finance.bb_order_refs` (order_id, shop reference, tracking, carrier).
  The Amazon order # is typed into the order's shop/seller reference field — confirm the exact JSON path on a
  known recent order before coding (likely `references.order_reference_for_seller`).
- Re-pull order lines for orders missing from `public.order_items` (1,387 in 2026) → write `revenue_item` +
  `commission` events directly to finance (replace the `-total` estimate row: set amount 0 / delete not allowed →
  upsert it to 0 with note `superseded`).
- Refunds: each order line refund → `customer_refund` (−amount, source_ref=refund id) and
  `commission_refund` (+commission refunded). Return/refund date = event_date.
- Accounting: pull transaction logs / payment statements (Mirakl TL/IV endpoints — confirm which are enabled for
  this shop) → `finance.payouts` + `cash_movements(in, bb_payout)`. Use statement commission to true-up
  `commission` per order when it differs.

### 2. amazon_gmail (hourly; backfill on first run)
Senders & parsing (verified on real emails):
- `auto-confirm@amazon.ca` subject `Ordered: ...` → body has `Order #\n7xx-xxxxxxx-xxxxxxx`, ship-to line
  (e.g. `LDAS – Brampton, Ontario`), item blocks `* <title>\n  Quantity: N\n  31.99 CAD`, and `Total\n65.06 CAD`.
  `is_business = ship_to ILIKE '%LDAS%'`. Personal orders are stored but never linked/costed.
- `shipment-tracking@amazon.ca` `Shipped: ...` → status=shipped.
- `return@amazon.ca` `Refund issued` / `Your refund for` → `Order #...`, `Total refund* $18.07` → `amazon_refunds`.
- `order-update@amazon.ca` `Return requested for order ...` → status=returned (no money yet).
- `payments-update@amazon.ca` Payment declined → flag exception.
- Delivery progress (Davinder 2026-12-09, 7-day rule; migration 038): Amazon.ca sends no "Delivered" email. Out for delivery
  (shipment-tracking@), delivery attempted / Delivery update (order-update@), Delivery estimate update / Delay in shipping
  (no-reply@) and Payment declined → `finance.amazon_delivery_events` (one row per Gmail message). `finance.v_amazon_delivery`:
  probably_delivered = out for delivery 12h+ ago with no attempt after; payment_hold = declined in 10 days, still 'ordered'.
  Feeds `ops.v_7day_breach` stages amazon_payment_hold / amazon_attempted / amazon_eta_late. Order id comes from the
  "Order #" line first (Track-package URLs can carry another order's id).
- Multiple orders can share one email; one order can span emails — key by Order #.
- Regex first; on parse failure send body to Claude (structured JSON tool) and log `parser=llm`.
- Every business purchase → `cash_movements(out, amazon_purchase)`; refund → `cash_movements(in, amazon_refund)`.
- Gmail query for backfill: `from:(auto-confirm@amazon.ca OR return@amazon.ca OR shipment-tracking@amazon.ca OR order-update@amazon.ca) after:2025/12/20`.

### 3. matcher (after 1 & 2)
1. Exact: `bb_order_refs.shop_reference` normalised (`\d{3}-\d{7}-\d{7}`) = `amazon_order_id` → link
   method=shop_reference, confirmed. One shop ref may contain several Amazon #s (split on space/comma).
2. Auto-suggest for BB orders (≥24h old, no link, route not own-stock): business Amazon orders placed 0–3 days
   after BB order date, qty match, title↔BB SKU similarity (learned `amazon_order_items.bb_sku` map first, then
   fuzzy/Claude). confidence ≥0.9 → confirmed `auto`; 0.6–0.9 → `suggested` (review queue); else unmatched.
3. One Amazon order → several BB orders: split `cost_share` by item price.
4. On confirm: post `amazon_cost` = −(item price × qty share + shipping share) ex-HST per BB order.
   Amazon refund on a linked order → `amazon_refund` (+, ex-HST).
5. Learn: confirmed links write `amazon_order_items.bb_sku`.
Own-stock orders (no Amazon link after 72h and SKU in `sku_landed_cost`) → `own_stock_cost` = −unit_cost × qty.

### 4. stallion_sync (every 3h)
- `GET /billing/transactions` (billing:read) since cursor; each entry has `shipment_id`, amount, and
  `adjustment.reason` for carrier adjustments. Fetch shipment for tracking number.
- Upsert `finance.shipping_labels`; match to BB order by tracking number (`bb_order_refs.tracking_number`),
  fallback Stallion order reference / recipient name+postal vs `public.orders`.
- Events: `label` (−cost), `label_adjustment` (±), return labels → `return_label`.
- Top-ups (Credit Receipt emails / credit transactions) → `cash_movements(out, stallion_topup)` only — NOT P&L.

### 5. uline_sync (daily)
- Gmail `from:(accounts.receivable@uline.ca OR accountsreceivable@uline.ca) subject:Invoice has:attachment`.
  PDF attachment → text → Claude extracts lines {item_no, description, qty, uom, unit_price}.
- Upsert `packaging_price_history`, roll latest into `packaging_materials.unit_cost`.
- Invoice total → `cash_movements(out, uline)`.

### 6. packaging_cost (nightly)
- For each order line: Σ over `sku_packaging` (effective at order date) qty_per_unit × qty × unit_cost
  → `packaging` event (−). SKU without a packaging recipe → exception `missing_packaging`.

### 7. daily_brief (07:00 America/Toronto)
Query `v_daily_pnl` (yesterday + MTD), `v_order_pnl`:
- Revenue, commission, product cost, packaging, shipping, refunds, profit, margin; MTD vs last month same days.
- 10 worst orders with reason (e.g. Amazon price rose, refund + no return, label adjustment).
- Exceptions: unmatched >48h, suggested links waiting, SKUs w/o packaging recipe, refunds where item not back at
  warehouse in 14d, Amazon refunds still owed (returned to Amazon but no refund in 10d), payment declined.
- Cash: BB payouts in vs Amazon + Stallion + ULINE out, week and MTD.
Deliver as Gmail draft to Davinder (never auto-send) + store in `finance.daily_briefs` (create table).

### 8. review UI (small Vercel page or Railway route)
- Queue of `suggested` links: BB order ↔ Amazon order side by side, approve/reject.
- SKU packaging recipe editor (pick ULINE items + qty per SKU) and own-stock landed cost editor.
- Monthly costs entry (ads etc.).
- Order drill-down: all cost_events for an order.

### 9. ship_queue (every minute) — Davinder 2026-11-29
- Insert into `finance.ship_requests` (order_id, action 'quote'|'buy', max_total default $15). Worker processes within a minute.
- Rules: every parcel 200 g, 6x4x6 in, Parcel, Stallion protection on, declared value $79.99 total (protection $0.59), cheapest trackable label.
  Item description starts with the COLOUR (from the title) then SKU, so the packing team picks the right variant.
- quote = Stallion POST /rates for both types "regular" (Canada Post, Intelcom, Whiz) and "courier" (UPS, GLS...), cheapest overall (nothing created/paid). buy = POST /shipments -> GET /rates/{id} -> cheapest (<= max_total else
  needs_approval) -> POST /labels/{id} (Idempotency-Key ship-label-<order>) -> Best Buy OR23 tracking -> OR24 ship.
- Guards: Best Buy state must be SHIPPING; never buy if the order already has a Stallion label. Address comes from Mirakl.
  If the customer gave a PO Box, ship to "PO BOX n" only (Davinder 2026-11-29; rural B-numbers fail Canada Post).
- Stallion token scopes needed: rates:read, shipments:write, labels:create (+ billing:read for stallion_sync).
- Ship gate (Davinder 2026-11-29): buy only if every line is own stock (sku_landed_cost) OR a confirmed Amazon link ships to
  the warehouse. Amazon-direct orders never get a Stallion label. Otherwise status 'blocked'. `override=true` forces one order.
- Address correction (Davinder 2026-12-02): `ship_to` jsonb on a Best Buy row overrides only the named fields (e.g. {"postal_code":"N2C 0B4"}).
- Reship (Davinder 2026-12-02): `reship=true` buys a replacement label for a SHIPPED/RECEIVED order (first label wrong), skips the existing-label guard and stock gate, then only updates tracking on Best Buy (OR23, no OR24); a refusal is recorded on the row.
- Reship costs (Davinder 2026-12-03): a reship sends a 2nd parcel, so the order carries every cost twice: label (stallion_sync), product
  (stock_cost: own_stock_cost at landed cost, source_ref `reship:<tracking>`) and packaging (packaging_cost: same recipe, `reship:<tracking>`).
  Counted only with an earlier outbound label, from 2026-07-01; voided reship labels are zeroed. Shared SQL: src/lib/reship.ts.
- Label on request (Davinder 2026-12-09): guards live in src/lib/shipGate.ts (decideBuy, tested). A buy with `override=true` (Davinder said yes
  to the quoted price for that order) passes the stock/landed-cost gate, Amazon-direct and an 'amazon' hold, and also labels SHIPPED/RECEIVED/CLOSED
  orders (tracking only to Best Buy, like a reship). It never passes a 'hold' hold, an existing label, CANCELED/REFUSED, waiting states or max_total.
  A quote's `error` starts with `buy check: OK|BLOCKED|SKIP|WAIT - <why>` so the price and the blocker are shown together.
- Void (Davinder 2026-12-03): action `void` + stallion_shipment_id -> POST /shipments/{id}/void (Stallion allows voids up to ~21 days; refund after ~14 days). Only for labels Davinder names.
- Holds: finance.order_holds kind 'hold' (never ship) or 'amazon' (needs Amazon link even if own-stock SKU). Release = released_at.
- Auto-accept: every minute, all Best Buy orders WAITING_ACCEPTANCE get an 'accept' request (OR21). Toggle app_settings 'auto_accept'.

## Build order
1. mirakl_sync (refs, missing lines, refunds) → 2. amazon_gmail + backfill → 3. matcher → 4. stallion_sync →
5. uline_sync + packaging_cost → 6. daily_brief → 7. review UI → 8. payouts/cash flow.

## Acceptance checks
- Pick 10 recent dropship orders by hand: P&L per order matches manual calc within $0.05.
- ≥95% of 2026 dropship orders confirmed-linked; every unmatched one appears in the brief.
- Re-running any job twice changes nothing (idempotency).
- `SELECT costing_status, count(*) FROM finance.v_order_pnl GROUP BY 1` — `complete` grows each day.

### 10. label_watch (hourly, slow lane) — Davinder 2026-12-01
- "With orders like Intelcom we need to check through the API and confirm our drop-off."
- Polls Stallion GET /shipments/{id} for outbound labels (shipping_labels + ship_requests) from the last 14 days that are
  not delivered/voided; stores status/last event in `finance.label_tracking` (first_moved_at = first time off 'ready').
- `v_dropoff_missing` = still 'ready' 24h+ (Stallion never received it = not dropped off). `v_at_stallion_not_scanned` = 'processing' 24h+ (at Stallion, carrier not scanned).
- On demand: app_settings 'label_watch_now' = true or ["SE..."] -> ship_queue runs label_watch within a minute.
- Scans (Davinder 2026-12-04, migration 032): /shipments/{id} has no scan history, so label_watch also reads GET /tracking/{tracking_number}.
  src/lib/tracking.ts: first physical scan = `dropped_off_at`, first non-Stallion scan = `carrier_scan_at`, delivered scan = `delivered_at`
  (real event times). Status: delivered > in_transit (carrier scan) > processing (Stallion scan only) > Stallion's own status.
  `v_label_timeline` = hours label -> drop-off -> carrier -> delivered. Debug one label: `npm run job -- label_watch --dry --only SE...`.
- Intelcom direct (Davinder 2026-12-09): Stallion's /tracking trails Intelcom's own site (269383014-A sat at "Received at Mississauga"
  while intelcom.ca showed it moving). Intelcom labels (SE..., or carrier contains intelcom) also read the public JSON
  `GET https://intelcom.ca/cfworker/v3/tracking/{id}/` (src/lib/intelcom.ts, no auth). Those events are merged into the Stallion list
  (source 'intelcom' = always a carrier scan; duplicates kept once). Failure = Stallion view only. Off: env INTELCOM_TRACKING=false.
  SCAN_RULES 3.

### 11. ops_lead (Telegram bot) — Davinder 2026-12-03 — SWITCHED OFF same day (API cost). Ops Lead is chat-only (a Claude project).
- Off: app_settings ops_lead_brief_time=false, telegram user not allowed; remove TELEGRAM_BOT_TOKEN on Railway to stop polling.
- Step 1 = READ-ONLY Ops Lead on Telegram (env TELEGRAM_BOT_TOKEN, ANTHROPIC_API_KEY, optional OPS_LEAD_MODEL). Long-polls getUpdates.
- Answers only `ops.telegram_users.allowed` users; unknown users get their Telegram ID back and are logged (worker_log 'telegram unknown user').
- Claude tool loop with two tools: `journal_page(order)` and `sql` (single SELECT/WITH, READ ONLY transaction, 20 s, 200 rows).
- Morning standup at app_settings 'ops_lead_brief_time' (Toronto, default "08:00") to allowed owners; `/brief` on demand.
- Conversation kept in `ops.telegram_messages` (last 12 h as context). No actions yet: approvals + acting come in step 2/3.

### 12. ops.tasks — Davinder 2026-12-03 (chat-only org)
- Davinder talks to Ops Lead (Claude project). Ops hands work to specialists with `ops.add_task(created_by, assignee, title, detail, order_id, due_at, priority)`.
- Every specialist starts each session with `SELECT * FROM ops.my_tasks('<agent>')`, then `ops.update_task(id, agent, 'doing'|'waiting'|'done'|'cancelled', result)`.
- Closing needs a result; tasks on an order leave NOTE lines in that order's journal. Board: `ops.v_open_tasks`.
- One instruction file per specialist (agents/<agent>.md), not one shared dump.

### 13. Stallion Desk — Davinder 2026-12-05 (migration 034, agents/stallion_desk*.md)
- Owns money between LDAS and Stallion after a label: void refunds, claims, returns at a branch, expiring postage, ops issues, adjustments.
- `stallion_sync` now stores every billing transaction in `finance.stallion_txns` (first run backfills from Jul 1; `--txns-since=YYYY-MM-DD`
  re-reads only transactions) and each label's `ship_code` (also filled by label_watch).
- `stallion_gmail` (hourly, slow lane): hello@stallionexpress.ca emails → `finance.stallion_cases` (claim | return_pickup | storage_fee |
  postage_expiring | ops_issue), parser `src/lib/stallionEmail.ts` (tested). `--backfill` re-reads from Jul 1, `--dry` prints.
- Worklist `ops.v_stallion_desk` (void refund credit landed / missing after 16 days, claim credit, pickups, postage). `ops.resolve_stallion_case`.

### 14. Reviews Agent — Davinder 2026-12-06 (migration 035, agents/reviews_agent*.md)
- `bb_evaluations` (every 6 h, slow lane): Mirakl OR51 GET /orders/{id}/evaluation per shipped/received order (90 days; re-check
  no-review orders every 12 h while < 60 days old, reviewed ones every 3 days) → `cs.bb_evaluations` (+ `cs.bb_evaluation_checks`).
  Never touches recovery_* fields. Review gone → gone_at (+ removed when a removal was in progress). New ≤3★ → journal NOTE, owner reviews_agent.
  `EVAL_MAX` per run (default 400); `--only=ID,ID`, `--dry`.
- `ops.update_review(order, agent, status, note, next_followup_at)`, worklist `ops.v_reviews_desk`, early warning `ops.v_review_risk`.
- Best Buy policy (§6.2/§13): no unsolicited customer contact or feedback requests, no incentives, removal only via Best Buy criteria
  or the customer's free consent after a fix in a customer-started thread. Agents only draft; Davinder sends.

### 15. Task pings — Davinder 2026-12-06 (migration 036, src/jobs/task_pings.ts)
- `ops.add_task` only inserts a row, so tasks sat until someone opened the agent. `task_pings` (every minute) sends a Telegram
  message when a task is created or reassigned, and once when its due time passes while still open/doing/waiting.
- Recipients per assignee: `ops.task_ping_routes.user_ids` (telegram user ids; the person must have messaged the bot once),
  else every `ops.telegram_users` row with role 'owner'. `muted=true` = no pings for that agent ('system' is muted).
- Uses the existing TELEGRAM_BOT_TOKEN. Receiving pings does not need `allowed` (that only gates Claude answers).
- `ops.task_pings` records each ping (claimed before send, released on Telegram failure → retried next minute, never doubled).
- Off: app_settings `task_pings` = false. Only tasks after `task_pings_since` (rollout) are pinged. `npm run job -- task_pings --dry` prints.
