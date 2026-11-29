-- Per-order holds (Davinder 2026-11-29). kind:
--   'hold'   : never buy a label / mark shipped (e.g. team is fixing the address with the customer)
--   'amazon' : treat as Amazon-sourced even if the SKU is own stock -> needs a linked Amazon order to the warehouse
-- Release by setting released_at (never delete).
CREATE TABLE IF NOT EXISTS finance.order_holds (
  order_id    varchar PRIMARY KEY,
  kind        varchar NOT NULL CHECK (kind IN ('hold', 'amazon')),
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz
);
