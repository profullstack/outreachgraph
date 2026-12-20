-- Short-lived, explicitly approved campaign-drafting grants. Only digests persist.
CREATE TABLE cli_device_grants (
  device_hash TEXT PRIMARY KEY,
  user_code_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'revoked')),
  expires_at TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL DEFAULT 5,
  next_poll_at TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE,
  token_expires_at TEXT
);
