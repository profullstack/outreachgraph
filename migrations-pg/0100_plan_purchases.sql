-- 0100_plan_purchases.sql
--
-- A payment for one prepaid plan term (Solo or Pro, thirty days), opened over
-- the same CoinPay hosted checkout the credit packs use. The SQLite copy in
-- migrations/ carries the reasoning. The two files create the same table.
--
-- The term itself is `billing_accounts.plan` and
-- `billing_accounts.period_ends_at`, which have existed since 0004.

CREATE TABLE IF NOT EXISTS plan_purchases (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  workspace_id text,
  user_id text,
  plan_id text NOT NULL,
  amount_usd double precision NOT NULL,
  term_days bigint NOT NULL,
  payment_id text NOT NULL UNIQUE,
  payment_url text,
  status text NOT NULL DEFAULT 'pending',
  paid_until text,
  review_reason text,
  created_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plan_purchases_org ON plan_purchases(organization_id, created_at DESC);
