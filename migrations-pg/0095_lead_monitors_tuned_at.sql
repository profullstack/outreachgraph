-- 0095_lead_monitors_tuned_at.sql (Postgres). See migrations/0095_lead_monitors_tuned_at.sql for the reasoning.
ALTER TABLE lead_monitors ADD COLUMN IF NOT EXISTS tuned_at text;
