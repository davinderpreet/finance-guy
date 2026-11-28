import type pg from "pg";

export type EventType =
  | "revenue_item" | "revenue_shipping" | "commission"
  | "amazon_cost" | "amazon_refund" | "own_stock_cost"
  | "packaging" | "label" | "label_adjustment" | "return_label"
  | "customer_refund" | "commission_refund" | "writeoff" | "restock_credit" | "other";

export interface LedgerEvent {
  order_id: string;
  event_date: string | Date;
  event_type: EventType;
  amount: number;          // + money in, - money out (CAD, pre-tax)
  source: string;          // mirakl | gmail_amazon | stallion | uline | manual | calc
  source_ref: string;      // id in the source system
  is_estimate?: boolean;
  note?: string | null;
}

/** The ONLY writer to finance.cost_events. Idempotent upsert on (order_id, event_type, source, source_ref). */
export async function upsertEvents(client: pg.Pool | pg.PoolClient, events: LedgerEvent[]): Promise<number> {
  if (events.length === 0) return 0;
  let written = 0;
  for (let i = 0; i < events.length; i += 500) {
    const chunk = events.slice(i, i + 500);
    const values: unknown[] = [];
    const rows = chunk.map((e, j) => {
      const b = j * 8;
      values.push(e.order_id, e.event_date, e.event_type, round2(e.amount), e.is_estimate ?? false, e.source, e.source_ref, e.note ?? null);
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8})`;
    });
    const r = await client.query(
      `INSERT INTO finance.cost_events (order_id,event_date,event_type,amount,is_estimate,source,source_ref,note)
       VALUES ${rows.join(",")}
       ON CONFLICT (order_id,event_type,source,source_ref) DO UPDATE
         SET amount=EXCLUDED.amount, is_estimate=EXCLUDED.is_estimate, event_date=EXCLUDED.event_date, note=EXCLUDED.note
       WHERE finance.cost_events.amount IS DISTINCT FROM EXCLUDED.amount
          OR finance.cost_events.is_estimate IS DISTINCT FROM EXCLUDED.is_estimate`,
      values,
    );
    written += r.rowCount ?? 0;
  }
  return written;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
