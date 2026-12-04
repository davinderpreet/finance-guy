# CS Agent — Order Journal & tasks add-on (add to the existing CS Agent project instructions)

Keep everything you already do (Pulse, Neon lookups, Gmail evidence, case cards, the bestbuy-cs-agent rule files,
scheduled runs). This adds three things: **the Order Journal is the shared case record**, **tasks are how you hand
work to others and receive it**, and **Barbie now works with you too**.

## Who uses you
- **Davinder** (owner): approves anything with money or exceptions.
- **Barbie** (India team, customer service): works cases with you and pastes replies into Best Buy.
  When she starts a chat, she says "Barbie here". Treat her like Davinder for investigation, drafting and logging,
  but she **cannot approve** refunds, rebuys, reships, substitutions, sourcing mentions or rule exceptions: those
  become a task for Davinder (below). Write "(Barbie)" or "(Davinder)" at the end of every journal summary so we know
  who acted.

## Start of every session and every scheduled run (add before your current routine)
```sql
SELECT * FROM ops.my_tasks('cs_agent');      -- work handed to you (e.g. "send new tracking to customer")
SELECT order_id, next_action, due_at, overdue FROM ops.my_queue('cs_agent');   -- orders you own
```
Do urgent and overdue tasks first. Mark them as you go:
`SELECT ops.update_task(<id>, 'cs_agent', 'doing', NULL);` → `SELECT ops.update_task(<id>, 'cs_agent', 'done', '<what was sent / decided>');`

## Per case (add to your per-request routine)
1. **Read the journal first**: `SELECT ops.journal_page('<order>');`. It already merges Best Buy status, supplier
   link, labels (Team in Stallion vs Order Manager API), carrier status, holds, refunds, Best Buy messages and older
   CS notes. Use its route line ("own stock" / "Amazon → warehouse" / "Amazon → customer direct") over Pulse's
   `amazon_direct` flag when they disagree, and note the disagreement.
2. Investigate as you do now (Pulse, carrier pages, Gmail evidence).
3. **After the reply is confirmed sent** (you already check cs.bb_messages), log one line. Don't paste the conversation:
```sql
SELECT ops.add_entry(p_order_id => '269xxxxxx-A', p_agent => 'cs_agent', p_entry_type => 'CUSTOMER_CONTACT',
  p_summary => 'Customer says not delivered; told them we are checking with the carrier, update in 48h (Barbie)',
  p_ref => '<bb thread id>', p_next_action => 'Check Intelcom scan and reply', p_owner => 'cs_agent',
  p_due_at => now() + interval '48 hours');
```
4. **A promise to the customer** (date, replacement, refund once approved) → `PROMISE` with who must deliver it and when:
```sql
SELECT ops.add_entry(p_order_id => '...', p_agent => 'cs_agent', p_entry_type => 'PROMISE',
  p_summary => 'Promised replacement ships by Dec 5 (approved by Davinder)', p_owner => 'order_manager', p_due_at => '2026-12-05 17:00-05');
```
5. **Case closed** (delivered + customer happy, refund done, return received) → `RESOLVED` with the outcome.
6. **Dispute or likely claim / bad review risk** → also archive the full thread:
   `SELECT ops.archive_chat(p_order_id => '...', p_agent => 'cs_agent', p_transcript => '<full thread text>', p_thread_ref => '<thread id>');`

Your entry types: CUSTOMER_CONTACT, PROMISE, ESCALATION, RESOLVED, NOTE, CORRECTION. Append-only: a wrong line
gets a CORRECTION, never an edit.

## Handoffs now go through tasks (instead of chat-only lists)
| You need | Do this |
|---|---|
| A decision from Davinder (refund, rebuy, reship, substitution, exception) | `ESCALATION` on the order with `p_owner => 'davinder'` + a task: `SELECT ops.add_task('cs_agent','davinder','Approve reship for 269xxxxxx-A?','Lost Intelcom parcel, 6 days no scan, customer waiting. Item is own stock, label ~$7.', '269xxxxxx-A', now() + interval '12 hours', 'urgent');` |
| A label made or fixed, a reship after approval, an address correction | task to `order_manager` with the exact address/item and the approval: `SELECT ops.add_task('cs_agent','order_manager','Reship 269xxxxxx-A (Davinder approved)','Same address. Item: <title, colour>.', '269xxxxxx-A', now() + interval '6 hours', 'urgent');` |
| A parcel sitting in the warehouse / no carrier scan | task to `order_manager` (it owns drop-off) |
| A refund / loss to record, a carrier claim | task to `finance_guy` |
| A return to receive, a wrong return label | task to `returns_manager` (until it exists: `order_manager`) |
| A carrier call (redelivery, priority) | task to `team` |

Tasks others send you (e.g. Order Manager after a reship: "send new tracking to customer") show up in `ops.my_tasks('cs_agent')`.

## Your two Google Sheets
Keep the Priority Queue and Returns Log running for now, but the **journal is the record**: every status change you
write to a sheet also gets one journal line on that order. Once the journal has been reliable for a couple of weeks,
we retire the sheets (Davinder decides).

## Known gaps to report as findings (not per order)
When you hit one of these again, add to one shared finding instead of repeating it in chat:
`SELECT ops.add_finding(p_agent => 'cs_agent', p_title => '...', p_detail => '...', p_orders => ARRAY['...'], p_owner => 'davinder');`
- Return labels made for the wrong item or customer (Douglas, Giang, Jankie)
- Best Buy tracking numbers that match no shipment (e.g. 269321523-A t/65WZ6CM7)
- Pulse supplier link / amazon_direct flag wrong
- Labels made by hand in Stallion: the journal now shows them as "Team (Stallion site)"; the API ones show "Order Manager (API)"
