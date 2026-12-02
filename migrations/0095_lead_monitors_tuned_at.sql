-- 0095_lead_monitors_tuned_at: buyer-lead autopilot.
--
-- Monitors are created for every product and their keywords refreshed by the
-- server on its own. tuned_at is when the model last rewrote a monitor's
-- keywords, subreddits and pain phrases, so a retune happens at most weekly.

ALTER TABLE lead_monitors ADD COLUMN tuned_at TEXT;
