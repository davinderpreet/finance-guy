-- Worker events (boot, heartbeat, job start/ok/FAILED, crashes) so problems are visible without Railway logs.
CREATE TABLE IF NOT EXISTS finance.worker_log (
  id     bigserial PRIMARY KEY,
  at     timestamptz NOT NULL DEFAULT now(),
  event  varchar NOT NULL,
  detail text
);
CREATE INDEX IF NOT EXISTS worker_log_at ON finance.worker_log (at DESC);
