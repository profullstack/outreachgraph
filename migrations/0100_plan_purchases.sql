-- 0100_plan_purchases.sql
--
-- A payment for one prepaid plan term (Solo or Pro, thirty days), opened over
-- the same CoinPay hosted checkout the credit packs use.
--
-- The row is what the webhook trusts: it is found by `payment_id` (the
-- checkout session id), and the organization and the plan granted are read
-- from it, never from the metadata the webhook arrives with.
--
-- The term itself lives where the plan already does. `billing_accounts.plan`
-- and `billing_accounts.period_ends_at` have existed since 0004. A confirmed
-- payment sets both, and the plan resolver treats a `period_ends_at` in the
-- past as Free. Nothing here renews by itself.
--
-- `status` moves pending -> confirmed exactly once, inside the transaction
-- that changes the billing account, so a webhook delivered twice grants once.
-- `needs_review` is a payment that was confirmed but not applied: the amount
-- was below the price of the plan, the plan is no longer sold, or the plan on
-- the account was set by hand. `review_reason` says which.

CREATE TABLE IF NOT EXISTS plan_purchases (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  workspace_id    TEXT,
  user_id         TEXT,
  plan_id         TEXT NOT NULL,
  amount_usd      REAL NOT NULL,
  term_days       INTEGER NOT NULL,
  -- The CoinPay checkout session id. Unique because it is the join key the
  -- webhook arrives with.
  payment_id      TEXT NOT NULL UNIQUE,
  payment_url     TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  -- The paid-until of the account after this payment was applied. Null until then.
  paid_until      TEXT,
  review_reason   TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plan_purchases_org ON plan_purchases(organization_id, created_at DESC);
