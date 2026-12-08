# Order Journal + tasks (shared with Ops Lead, Order Manager, Finance Guy)

LDAS now runs several agents on one shared record per order in Neon (schema `ops`). You keep working exactly as
before (cs.case_log, cs.followups, cs.learned_rules). Your cs.case_log lines already appear in every order's journal
automatically, so you do NOT log twice. Three additions:

## 1. Read the journal in every `check`
```sql
SELECT ops.journal_page('269xxxxxx-A');
```
One page: Best Buy status, customer, items, route (own stock / Amazon → warehouse / Amazon → customer direct),
labels and who made them ("Team (Stallion site)" = made by hand, "Order Manager (API)" = made by the system),
carrier status (ready = not dropped off, processing = at Stallion, in_transit, delivered), holds, money, Best Buy
messages, your case_log, and notes from the other agents. When the journal's route and Pulse's amazon_direct flag
disagree, trust the journal and say so.

## 2. Your task list (top of EVERY command, not only `morning briefing`)
```sql
SELECT * FROM ops.my_tasks('cs_agent');
```
Others hand you work here, e.g. Order Manager after a reship: "Send new tracking to customer for 269xxxxxx-A".
Acknowledge as soon as you pick a task up (`doing`), so the sender sees it landed; `waiting` when it waits on the customer;
close with what was done (required). Open tasks past their due time ping Davinder:
```sql
SELECT ops.update_task(<id>, 'cs_agent', 'doing', 'Picked up: drafting address request');
SELECT ops.update_task(<id>, 'cs_agent', 'waiting', 'Address asked Dec 8, waiting on customer');
SELECT ops.update_task(<id>, 'cs_agent', 'done', 'New tracking sent to customer (FR + EN)');
```

## 3. Hand work to others with a task (instead of only telling Davinder in chat)
```sql
SELECT ops.add_task(
  'cs_agent',            -- from you
  'order_manager',       -- to: order_manager | finance_guy | davinder | team | ops_lead
  'Reship 269xxxxxx-A — Davinder approved, lost Intelcom parcel',   -- one clear outcome
  'Same address. Item: <title, colour>. Customer promised ship by Dec 5.',  -- everything they need
  '269xxxxxx-A',         -- order id
  now() + interval '6 hours',   -- always set a due time; if empty it defaults (urgent 6h, normal 24h, low 72h)
  'urgent');             -- urgent | normal | low
```
| Need | Assign to |
|---|---|
| Decision: refund, rebuy, reship, substitution, exception, sourcing mention | `davinder` |
| Label made/fixed, reship after approval, address correction, parcel sitting in the warehouse, drop-off | `order_manager` |
| Refund/loss to record, carrier claim money | `finance_guy` |
| Carrier call (redelivery, priority) | `team` |
| Not sure who | `ops_lead` |

Each task also leaves a line in that order's journal, so everyone sees it was handed over.

## 4. Close the case on the journal
Your cs.case_log shows in the timeline, but only a journal entry closes the order card for everyone. When a case is
finished (delivered and customer OK, refund done, return received, nothing owed), write:
```sql
SELECT ops.add_entry(p_order_id => '269xxxxxx-A', p_agent => 'cs_agent', p_entry_type => 'RESOLVED',
  p_summary => 'Delivered direct Nov 23; warehouse label voided; nothing owed');
```
Also close your own cs.followups for that order as usual. Do this without being asked whenever you conclude a case
is finished, and say "logged resolved" in one line.

## Problems that keep repeating
Log once as a finding instead of repeating per case (e.g. wrong return labels, Best Buy tracking that matches no shipment):
```sql
SELECT ops.add_finding(p_agent => 'cs_agent', p_title => '...', p_detail => '...', p_orders => ARRAY['...'], p_owner => 'davinder');
```
