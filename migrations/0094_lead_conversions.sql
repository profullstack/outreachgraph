-- 0094_lead_conversions: trace a buyer-lead reply to the visit, signup and sale.
--
-- Every link a drafted reply carries is tagged ref=og.<lead id>. The pixel
-- (/api/v1/public/px.js on the product's own site) reads that tag on landing,
-- keeps it in the visitor's browser, and reports a visit, and later a signup or
-- a purchase, against the lead. One row per event; a visitor counts once per
-- event per lead, so a reload is not a second visit.

CREATE TABLE IF NOT EXISTS lead_conversions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  lead_id TEXT NOT NULL REFERENCES community_leads(id) ON DELETE CASCADE,
  -- 'visit' | 'signup' | 'purchase'
  event TEXT NOT NULL,
  -- Purchase value in cents, when the site says.
  value_cents INTEGER,
  -- sha256 of a per-browser id the pixel generates; never an address.
  visitor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_conversions_once
  ON lead_conversions(lead_id, event, visitor);
CREATE INDEX IF NOT EXISTS idx_lead_conversions_ws
  ON lead_conversions(workspace_id, created_at);
