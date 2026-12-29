/**
 * Counting what a workspace has used, and refusing when it runs out.
 *
 * `packages/policy` has had a `budget_exhausted` gate since the first version
 * and nothing has ever set it — `budgetExhausted` was simply never passed, so
 * the gate was dead code protecting nothing. This is the other half.
 *
 * Usage is **derived, never counted into a column.** A `credits_used` integer
 * incremented on every send is a number that drifts: a crashed job, a retried
 * request or a manual database fix leaves it permanently wrong, and nothing
 * ever notices because there is nothing to compare it against. Deriving from
 * `interactions` means the meter and the audit trail cannot disagree, and a
 * recount is a query rather than a migration.
 */

import {
  ADMIN_PLAN,
  effectivePlan,
  newId,
  periodStart,
  type CreditBalance,
  type Plan,
  type PlanAccount,
  type UsageSnapshot,
} from '@outreachgraph/domain';
import { queryOne, type Client } from '@outreachgraph/db';
import { creditsFor, organizationFor, settleProspectCredits } from './credits';

/**
 * What this workspace has used in the calendar month containing `at`.
 *
 * Prospects are counted distinct: contacting the same person four times in a
 * cadence costs one, which is what makes the follow-up that actually works
 * free rather than penalised.
 */
export async function usageFor(
  db: Client,
  workspaceId: string,
  at: Date = new Date(),
): Promise<UsageSnapshot> {
  const since = periodStart(at).toISOString();

  const contacted = await queryOne<{ n: number }>(
    db,
    `SELECT count(DISTINCT person_id) AS n FROM interactions
      WHERE workspace_id = ? AND direction = 'outbound' AND occurred_at >= ?`,
    [workspaceId, since],
  );

  const cells = await queryOne<{ n: number }>(
    db,
    `SELECT coalesce(sum(quantity), 0) AS n FROM usage_events
      WHERE workspace_id = ? AND unit = 'research_cell' AND occurred_at >= ?`,
    [workspaceId, since],
  );

  return {
    prospectsContacted: Number(contacted?.n ?? 0),
    gridCells: Number(cells?.n ?? 0),
  };
}

/**
 * Whether this workspace belongs to an organization that platform staff own.
 *
 * Keyed on the **owner**, not on membership. A staff account added to a
 * customer's organization to look at a problem is a `member` or a `viewer`
 * there, and that must not silently lift the customer's ceiling — the
 * exemption is meant to stop us metering ourselves, not to leak onto whoever
 * we last helped.
 */
async function isStaffOrganization(db: Client, workspaceId: string): Promise<boolean> {
  const row = await queryOne<{ n: number }>(
    db,
    `SELECT count(*) AS n
       FROM workspaces w
       JOIN organization_members m ON m.organization_id = w.organization_id
       JOIN users u ON u.id = m.user_id
      WHERE w.id = ? AND m.role = 'owner' AND u.is_admin = 1`,
    [workspaceId],
  );

  return Number(row?.n ?? 0) > 0;
}

/**
 * The billing row behind a workspace, as stored: the plan, whether the
 * account is active, and when its paid term ends. Undefined when the
 * organization has no billing account yet.
 */
export async function planAccountFor(
  db: Client,
  workspaceId: string,
): Promise<PlanAccount | undefined> {
  const row = await queryOne<{ plan: string; status: string; period_ends_at: string | null }>(
    db,
    `SELECT b.plan, b.status, b.period_ends_at
       FROM workspaces w
       JOIN billing_accounts b ON b.organization_id = w.organization_id
      WHERE w.id = ?`,
    [workspaceId],
  );

  if (!row) return undefined;
  return { plan: row.plan, status: row.status, periodEndsAt: row.period_ends_at ?? null };
}

/**
 * The plan this workspace is on at `at`.
 *
 * Billing lives on the organization rather than the workspace, so two
 * workspaces in one organization share an allowance. That is deliberate: the
 * alternative is a customer creating workspaces to reset a meter.
 */
export async function planFor(
  db: Client,
  workspaceId: string,
  at: Date = new Date(),
): Promise<Plan> {
  // Staff first, because it is the one answer a billing row must not be able
  // to override. Doing it here rather than at each call site is what makes it
  // cover the approval queue, autopilot, the cadence runner and the research
  // grid at once — `planFor` is the only road to a limit, so an exemption
  // placed anywhere else is one that some fourth caller has to remember.
  if (await isStaffOrganization(db, workspaceId)) return ADMIN_PLAN;

  // `effectivePlan` holds the rules, so they can be tested without a
  // database: no billing account is the free plan, not unlimited (a workspace
  // that predates billing must not be the one that can send without limit);
  // an account that is not active keeps its plan's shape but is treated as
  // free for limits; and a paid term that has ended is free, because plans
  // are prepaid and nothing renews by itself.
  return effectivePlan(await planAccountFor(db, workspaceId), at);
}

export interface BudgetStatus {
  readonly exhausted: boolean;
  readonly plan: Plan;
  readonly usage: UsageSnapshot;
  /** Prepaid credits behind the plan's allowance. */
  readonly credits: CreditBalance;
  /** True while the month's allowance is spent and credits are covering it. */
  readonly onCredits: boolean;
  readonly reason?: string;
}

/**
 * Whether outbound work is still within the month's allowance.
 *
 * Called on the policy path, where it becomes the `budgetExhausted` input to
 * the deterministic engine rather than a separate check somewhere else. That
 * matters: a limit enforced outside the policy engine is a limit that the
 * approval queue, autopilot and the cadence runner each have to remember
 * independently, and one of them eventually will not.
 */
export async function budgetStatus(
  db: Client,
  workspaceId: string,
  at: Date = new Date(),
): Promise<BudgetStatus> {
  const [organizationId, plan, usage] = await Promise.all([
    organizationFor(db, workspaceId),
    planFor(db, workspaceId, at),
    usageFor(db, workspaceId, at),
  ]);

  // Two allowances, checked in the order they are consumed: the monthly one
  // first because it refills and costs nothing to use, then prepaid credits.
  // Spending credits while the plan still has room would be charging a
  // customer for something they had already paid for.
  const overPlan = usage.prospectsContacted >= plan.prospectsPerMonth;

  // Settle before reading the balance, or the balance is the one from before
  // this month's overage and the gate opens on credits that are already owed.
  // Only when there is genuinely an overage: the common path does no writes.
  if (organizationId && usage.prospectsContacted > plan.prospectsPerMonth) {
    await settleProspectCredits(db, {
      organizationId,
      workspaceId,
      allowance: plan.prospectsPerMonth,
      periodStartIso: periodStart(at).toISOString(),
      at,
    });
  }

  const credits = organizationId
    ? await creditsFor(db, organizationId)
    : { granted: 0, spent: 0, remaining: 0 };
  const onCredits = overPlan && credits.remaining > 0;
  const exhausted = overPlan && credits.remaining <= 0;

  return {
    exhausted,
    plan,
    usage,
    credits,
    onCredits,
    ...(exhausted
      ? {
          reason:
            `The ${plan.name} plan covers ${plan.prospectsPerMonth} prospects a month and ` +
            `${usage.prospectsContacted} have been contacted. ` +
            (credits.granted > 0
              ? 'The prepaid credits behind it are spent too.'
              : 'Buy prospect credits or move up a plan to continue.'),
        }
      : {}),
  };
}

/**
 * Records research spend.
 *
 * One row per answered cell rather than one per grid, so a grid abandoned
 * halfway is charged for what it actually consumed. The unit is named
 * `research_cell` rather than reusing `ai` because the two are metered against
 * different allowances and a shared name would make them impossible to
 * separate later.
 */
export async function recordResearchUsage(
  db: Client,
  input: {
    readonly workspaceId: string;
    readonly campaignId?: string | undefined;
    readonly personId?: string | undefined;
    readonly cells: number;
    readonly at?: string;
  },
): Promise<void> {
  if (input.cells <= 0) return;

  await db.execute({
    sql: `INSERT INTO usage_events (id, workspace_id, campaign_id, person_id, unit,
          quantity, occurred_at)
          VALUES (?, ?, ?, ?, 'research_cell', ?, ?)`,
    args: [
      newId('usageEvent'),
      input.workspaceId,
      input.campaignId ?? null,
      input.personId ?? null,
      input.cells,
      input.at ?? new Date().toISOString(),
    ],
  });
}
