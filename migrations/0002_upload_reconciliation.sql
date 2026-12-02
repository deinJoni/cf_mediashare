-- Upload reconciliation state (issue #13).
-- Additive-only: pending upload sessions become first-class rows, and durable
-- purge tasks make best-effort R2 cleanup observable and retryable.

PRAGMA foreign_keys = ON;

CREATE TABLE upload_sessions (
  media_id               TEXT PRIMARY KEY,
  group_id               TEXT NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  uploader_id            TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind                   TEXT NOT NULL CHECK (kind IN ('photo', 'video')),
  r2_key_original        TEXT NOT NULL,
  r2_key_display         TEXT NOT NULL,
  r2_key_thumb           TEXT NOT NULL,
  original_ext           TEXT NOT NULL,
  original_content_type  TEXT NOT NULL,
  -- The size claimed at presign. Finalize requires the R2 original to match it.
  claimed_size_bytes     INTEGER NOT NULL CHECK (claimed_size_bytes > 0),
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- TTL scans are newest-independent; cascades look sessions up by owner/group.
CREATE INDEX idx_upload_sessions_created ON upload_sessions (created_at);
CREATE INDEX idx_upload_sessions_uploader ON upload_sessions (uploader_id);
CREATE INDEX idx_upload_sessions_group ON upload_sessions (group_id);

-- Durable record of R2 objects that should be deleted. Rows are enqueued in
-- the same D1 batch as the authoritative metadata deletion, then a best-effort
-- purge removes them. Failures keep the task row and are retried by reconcile.
CREATE TABLE r2_purge_tasks (
  r2_key     TEXT PRIMARY KEY,
  source     TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_r2_purge_tasks_created ON r2_purge_tasks (created_at, r2_key);
