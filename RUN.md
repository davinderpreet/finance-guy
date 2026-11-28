# Finance Guy compute — how to run

```
npm install && npm run build
cp .env.example .env   # fill in keys
set -a; source .env; set +a
```

## Piece 1 — Mirakl sync
1. `npm run job -- mirakl_sync --probe`      # prints raw JSON of recent orders; confirm the Amazon # sits in references.order_reference_for_seller
2. `npm run job -- mirakl_sync --backfill --dry`   # counts only, writes nothing
3. `npm run job -- mirakl_sync --backfill`         # writes refs, shop-reference links, refunds (2026)
4. `npm run job -- mirakl_sync --fill-gaps`        # re-pulls the ~1,387 orders with no item rows
5. Railway cron hourly: `npm run job -- mirakl_sync`

Check:
```sql
SELECT count(*), count(shop_reference), count(tracking_number) FROM finance.bb_order_refs;
SELECT method, status, count(*) FROM finance.order_links GROUP BY 1,2;
SELECT event_type, count(*), sum(amount) FROM finance.cost_events WHERE event_type IN ('customer_refund','commission_refund') GROUP BY 1;
```

## Cloud (no local machine)
- Railway → Deploy from GitHub `finance-guy`. railway.json sets build + `node dist/src/scheduler.js` (always on, restarts on crash).
- Variables: DATABASE_URL, MIRAKL_BASE_URL, MIRAKL_API_KEY (+ later GMAIL_*, STALLION_API_TOKEN).
- First deploy: set `PAUSE_JOBS=1` and `RUN_ON_BOOT=mirakl_sync --probe`, read Deploy Logs. Then `RUN_ON_BOOT=mirakl_sync --backfill --dry`, then remove both variables to start the hourly schedule.
