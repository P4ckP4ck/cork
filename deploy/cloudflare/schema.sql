CREATE TABLE IF NOT EXISTS snapshots (
  project_id TEXT PRIMARY KEY,
  project_name TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  board_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_ops (
  op_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_ops_created
  ON pending_ops(created_at, op_id);
