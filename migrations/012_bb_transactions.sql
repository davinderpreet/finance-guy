-- Best Buy (Mirakl) accounting transaction lines (TL02), raw, for payouts and hidden fees.
CREATE TABLE IF NOT EXISTS finance.bb_transactions (
  id               varchar PRIMARY KEY,
  transaction_type varchar,
  amount           numeric(12,2),
  currency         varchar,
  order_id         varchar,
  order_line_id    varchar,
  date_created     timestamptz,
  transaction_date timestamptz,
  payment_state    varchar,
  billing_cycle    varchar,          -- accounting document / billing cycle the line was paid in
  raw              jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS bb_tx_type_idx ON finance.bb_transactions (transaction_type);
CREATE INDEX IF NOT EXISTS bb_tx_order_idx ON finance.bb_transactions (order_id);
CREATE INDEX IF NOT EXISTS bb_tx_date_idx ON finance.bb_transactions (transaction_date);

-- Best Buy accounting documents (IV01): payout statements, subscription, manual invoices with descriptions.
CREATE TABLE IF NOT EXISTS finance.bb_invoices (
  id            varchar PRIMARY KEY,
  invoice_id    bigint,
  doc_type      varchar,
  issue_date    timestamptz,
  start_time    timestamptz,
  end_time      timestamptz,
  state         varchar,
  amount_transferred numeric(12,2),
  total_charged_incl_tax numeric(12,2),
  description   text,
  raw           jsonb NOT NULL
);
