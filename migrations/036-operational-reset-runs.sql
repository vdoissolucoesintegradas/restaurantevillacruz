-- A one-time marker prevents an explicitly requested operational reset from repeating.
CREATE TABLE IF NOT EXISTS operational_reset_runs (
  id text PRIMARY KEY,
  executed_at timestamptz NOT NULL DEFAULT now(),
  counts jsonb NOT NULL,
  backup_file text NOT NULL,
  backup_sha256 text NOT NULL
);
