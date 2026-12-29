/**
 * What a plan includes (PRD §30).
 *
 * The unit is **unique prospects contacted in a calendar month**, and that
 * choice is the whole design. Three alternatives were available and each is
 * worse:
 *
 *   - *Messages sent* rewards volume, which is the behaviour that burns a
 *     sending domain, and is trivially gamed by splitting a message in two.
 *   - *Seats alone* means a workspace that doubles its output pays the same,
 *     so price stops tracking value in either direction.
 *   - *Model calls* is honest about our cost and meaningless to a buyer, who
 *     cannot predict it and did not ask for it.
 *
 * A contacted prospect is the thing the customer actually wanted, it is hard
 * to inflate, and it happens to track our own cost closely: composition spend
 * scales with prospects reasoned about rather than with messages produced.
 *
 * Research is metered separately, in cells. A grid is the one action in the
 * product where a single click can spend a large amount of model budget, and
 * folding it into the prospect count would let a two-hundred-cell grid consume
 * a month's sending allowance without sending anything.
 */

export const PLAN_IDS = ['free', 'solo', 'pro', 'team'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/**
 * Every plan a workspace can actually be on, including the one that cannot be
 * bought. Kept separate from `PlanId` so that the purchasable list — pricing
 * pages, plan pickers, anything a customer chooses from — stays exactly four.
 */
export type EffectivePlanId = PlanId | 'admin';

export interface Plan {
  readonly id: EffectivePlanId;
  readonly name: string;
  /**
   * Price in whole US dollars for one prepaid term of `PLAN_TERM_DAYS` days.
   * `null` means "talk to us".
   */
  readonly priceUsd: number | null;
  /** Unique prospects that may be contacted per calendar month. */
  readonly prospectsPerMonth: number;
  /** Research grid cells that may be answered per calendar month. */
  readonly gridCellsPerMonth: number;
  /** Whether unattended sending is available at all. */
  readonly autopilot: boolean;
  /** Whether the machine surfaces are included. */
  readonly api: boolean;
  readonly seats: number;
}

export const PLANS: Readonly<Record<PlanId, Plan>> = {
  free: {
    id: 'free',
    name: 'Free',
    priceUsd: 0,
    // Deliberately lower than a comparable free tier elsewhere, because a
    // prospect here arrives researched, scored and drafted for. The unit is
    // worth more, so the ceiling can be lower without the tier feeling thin.
    prospectsPerMonth: 25,
    gridCellsPerMonth: 50,
    autopilot: false,
    api: false,
    seats: 1,
  },
  solo: {
    id: 'solo',
    name: 'Solo',
    priceUsd: 29,
    prospectsPerMonth: 250,
    gridCellsPerMonth: 500,
    autopilot: false,
    api: true,
    seats: 1,
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    priceUsd: 79,
    prospectsPerMonth: 1500,
    gridCellsPerMonth: 5000,
    autopilot: true,
    api: true,
    seats: 1,
  },
  team: {
    id: 'team',
    name: 'Team',
    priceUsd: null,
    prospectsPerMonth: 5000,
    gridCellsPerMonth: 20000,
    autopilot: true,
    api: true,
    seats: 3,
  },
};

/**
 * What a platform administrator's own organization runs on.
 *
 * Deliberately absent from `PLANS` and from `PLAN_IDS`, so `planById` can
 * never resolve into it: a customer row whose `plan` column read 'admin' —
 * whether by a typo, a bad import or someone reaching the database — would
 * otherwise be silently unlimited. The only way here is the staff check in
 * `planFor`.
 *
 * The ceilings are large finite numbers rather than `Infinity` because the
 * same values are serialised to JSON by `GET /usage`, and `Infinity` is not
 * representable there — it becomes `null`, which reads as "no data" rather
 * than "no limit".
 */
export const ADMIN_PLAN: Plan = {
  id: 'admin',
  name: 'Admin',
  priceUsd: 0,
  prospectsPerMonth: Number.MAX_SAFE_INTEGER,
  gridCellsPerMonth: Number.MAX_SAFE_INTEGER,
  autopilot: true,
  api: true,
  seats: Number.MAX_SAFE_INTEGER,
};

export function planById(id: string): Plan {
  // An unrecognised plan is treated as free rather than as unlimited. The
  // failure mode of the other default is a workspace on a typo'd plan name
  // sending without limit, which nobody notices until the bill or the
  // blocklist arrives.
  return PLANS[id as PlanId] ?? PLANS.free;
}

/**
 * How long one payment for a plan lasts.
 *
 * Plans are prepaid terms: one payment, thirty days, and nothing renews by
 * itself because no payment method is stored. When the term ends the account
 * is back on Free until somebody pays again.
 */
export const PLAN_TERM_DAYS = 30;
const DAY_MS = 86_400_000;

/** A plan that can be bought with one payment: it is in `PLANS` and has a price above zero. */
export type PurchasablePlan = Plan & { readonly id: PlanId; readonly priceUsd: number };

/**
 * The plan with this id, if a checkout may sell it.
 *
 * Free has nothing to pay for and Team has no listed price, so neither is
 * returned. The id is matched against `PLAN_IDS` rather than read off the
 * object, so `constructor` and friends are not plans.
 */
export function purchasablePlan(id: string): PurchasablePlan | undefined {
  if (!(PLAN_IDS as readonly string[]).includes(id)) return undefined;
  const plan = PLANS[id as PlanId];
  if (plan.priceUsd === null || plan.priceUsd <= 0) return undefined;
  return plan as PurchasablePlan;
}

/** Every plan a checkout may sell, in `PLAN_IDS` order. */
export function purchasablePlans(): PurchasablePlan[] {
  return PLAN_IDS.flatMap((id) => purchasablePlan(id) ?? []);
}

/** The billing row of an organization, as stored. */
export interface PlanAccount {
  readonly plan: string;
  readonly status: string;
  /**
   * When the paid term ends, as an ISO time. Null on a row with no term: a
   * plan somebody set by hand, which has no end date.
   */
  readonly periodEndsAt: string | null;
}

/** True when the row carries an end date that has passed (or cannot be read). */
function termOver(account: PlanAccount, at: Date): boolean {
  if (account.periodEndsAt === null) return false;
  return !(Date.parse(account.periodEndsAt) > at.getTime());
}

/**
 * The plan in force at `at`.
 *
 * No row is Free. A row that is not `active` is Free for limits. A row whose
 * paid term has ended is Free: that is the whole of "nothing renews by
 * itself". A row with no end date keeps its plan, as it did before terms
 * existed.
 */
export function effectivePlan(account: PlanAccount | undefined, at: Date): Plan {
  if (!account) return PLANS.free;
  if (account.status !== 'active') return PLANS.free;
  if (termOver(account, at)) return PLANS.free;
  return planById(account.plan);
}

/**
 * The end of the paid term in force at `at`, or null when there is none:
 * no row, a row that is not active, Free, an ended term, or no end date.
 */
export function paidUntil(account: PlanAccount | undefined, at: Date): string | null {
  if (!account || account.status !== 'active' || account.periodEndsAt === null) return null;
  if (termOver(account, at)) return null;
  if (planById(account.plan).id === 'free') return null;
  return account.periodEndsAt;
}

/** Why a payment cannot change this account's plan. */
export type PlanTermRefusal = 'account_not_active' | 'plan_set_by_hand';

export type PlanTermDecision =
  | {
      readonly ok: true;
      /** `new`: no term was running. `extend`: same plan. `switch`: another plan. */
      readonly change: 'new' | 'extend' | 'switch';
      readonly planId: PlanId;
      readonly paidUntil: string;
    }
  | { readonly ok: false; readonly reason: PlanTermRefusal };

/**
 * What one confirmed payment for `purchased` does to an account, at `at`.
 *
 *   - No term running (no row, Free, or a term that has ended): the plan
 *     starts now and runs `PLAN_TERM_DAYS` days.
 *   - The same plan is running: the term is extended from its current end,
 *     not from now, so paying early loses nothing.
 *   - Another priced plan is running: the account switches now. The time
 *     still unused is carried over at what was paid for it, so it becomes
 *     `unused x old price / new price` of the new plan on top of the new
 *     term. Carrying it day for day would sell the dearer plan at the cheaper
 *     plan's price.
 *
 * Refused, rather than guessed at, when the row is not this code's to change:
 * an account that is not `active`, or a plan somebody set by hand (no end
 * date, no listed price, or a name that is not in `PLANS`).
 */
export function nextPlanTerm(
  account: PlanAccount | undefined,
  purchased: PurchasablePlan,
  at: Date,
): PlanTermDecision {
  const termMs = PLAN_TERM_DAYS * DAY_MS;
  const fresh = (): PlanTermDecision => ({
    ok: true,
    change: 'new',
    planId: purchased.id,
    paidUntil: new Date(at.getTime() + termMs).toISOString(),
  });

  if (!account) return fresh();
  if (account.status !== 'active') return { ok: false, reason: 'account_not_active' };
  if (account.plan === 'free') return fresh();

  if (!(PLAN_IDS as readonly string[]).includes(account.plan)) {
    return { ok: false, reason: 'plan_set_by_hand' };
  }
  const current = PLANS[account.plan as PlanId];

  if (account.periodEndsAt === null) return { ok: false, reason: 'plan_set_by_hand' };
  if (termOver(account, at)) return fresh();

  const endsAt = Date.parse(account.periodEndsAt);

  if (current.id === purchased.id) {
    return {
      ok: true,
      change: 'extend',
      planId: purchased.id,
      paidUntil: new Date(endsAt + termMs).toISOString(),
    };
  }

  if (current.priceUsd === null || current.priceUsd <= 0) {
    return { ok: false, reason: 'plan_set_by_hand' };
  }

  const carriedMs = Math.floor(((endsAt - at.getTime()) * current.priceUsd) / purchased.priceUsd);
  return {
    ok: true,
    change: 'switch',
    planId: purchased.id,
    paidUntil: new Date(at.getTime() + termMs + carriedMs).toISOString(),
  };
}

export interface UsageSnapshot {
  readonly prospectsContacted: number;
  readonly gridCells: number;
}

export interface QuotaVerdict {
  readonly exhausted: boolean;
  /** Which allowance ran out, when one has. */
  readonly limit?: 'prospects' | 'grid_cells';
  readonly used: number;
  readonly allowed: number;
  readonly reason?: string;
}

/**
 * Whether this workspace may contact one more prospect.
 *
 * Note what is *not* checked: whether this particular person has been
 * contacted before. Someone already contacted this month costs nothing more,
 * which is what makes a cadence's later steps free and stops the meter
 * punishing the follow-up that actually works.
 */
export function checkProspectQuota(plan: Plan, usage: UsageSnapshot): QuotaVerdict {
  const used = usage.prospectsContacted;
  const allowed = plan.prospectsPerMonth;

  if (used < allowed) return { exhausted: false, used, allowed };

  return {
    exhausted: true,
    limit: 'prospects',
    used,
    allowed,
    reason: `The ${plan.name} plan covers ${allowed} prospects a month and ${used} have been contacted.`,
  };
}

export function checkGridQuota(plan: Plan, usage: UsageSnapshot, cells: number): QuotaVerdict {
  const used = usage.gridCells;
  const allowed = plan.gridCellsPerMonth;

  if (used + cells <= allowed) return { exhausted: false, used, allowed };

  return {
    exhausted: true,
    limit: 'grid_cells',
    used,
    allowed,
    reason: `The ${plan.name} plan covers ${allowed} research answers a month; ${used} are used and this grid needs ${cells}.`,
  };
}

/**
 * The first instant of the calendar month containing `at`, in UTC.
 *
 * Calendar months rather than rolling thirty-day windows, because a customer
 * asking "how much have I used this month" means the month on their calendar,
 * and a window that drifts is one nobody can reconcile against an invoice.
 */
export function periodStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}
