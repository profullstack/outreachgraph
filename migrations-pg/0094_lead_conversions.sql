-- 0094_lead_conversions.sql (Postgres). See migrations/0094_lead_conversions.sql for the reasoning.
CREATE TABLE IF NOT EXISTS lead_conversions (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  lead_id text NOT NULL REFERENCES community_leads(id) ON DELETE CASCADE,
  event text NOT NULL,
  value_cents integer,
  visitor text NOT NULL,
  created_at text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_conversions_once
  ON lead_conversions(lead_id, event, visitor);
CREATE INDEX IF NOT EXISTS idx_lead_conversions_ws
  ON lead_conversions(workspace_id, created_at);
