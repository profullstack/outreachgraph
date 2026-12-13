CREATE TABLE team_inbox_purchases (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  payment_id          TEXT UNIQUE,
  payment_url         TEXT,
  checkout_expires_at TEXT NOT NULL,
  paid_until          TEXT,
  created_at          TEXT NOT NULL
);

CREATE INDEX idx_team_inbox_purchases_workspace ON team_inbox_purchases(workspace_id, created_at);
