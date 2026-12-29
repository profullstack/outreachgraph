/**
 * Buying a plan term, and applying it when the money arrives.
 *
 * A plan is a prepaid term: one payment, `PLAN_TERM_DAYS` days, and nothing
 * renews by itself because no payment method is stored. It is one more
 * product on the rail the credit packs use. The session is opened with the
 * same `createCheckoutSession`, the payment is reported to the same callback,
 * and `handleCoinPayWebhook` verifies the signature once before any product
 * is looked at. This file has no route and checks no signature of its own.
 *
 * The same two halves that must not trust each other, joined the same way:
 * checkout writes a `plan_purchases` row keyed by the checkout session id, and
 * the webhook grants what *that row* says to *that row's* organization.
 * Metadata rides along for a support ticket and decides nothing.
 *
 * What a payment does to the account is `nextPlanTerm` in the domain package,
 * and where the term is stored is the billing account that already holds the
 * plan (`billing_accounts.plan`, `period_ends_at`). `planFor` reads those two
 * columns, so a term that has ended is Free without a job having to run.
 */

import { now, queryOne, withTransaction, type Client } from '@outreachgraph/db';
import {
  PLAN_TERM_DAYS,
  newId,
  nextPlanTerm,
  paidUntil,
  purchasablePlan,
  purchasablePlans,
  type PlanAccount,
  type PlanTermRefusal,
  type PurchasablePlan,
} from '@outreachgraph/domain';
import type { CoinPayClient, ReadWebhook } from '@outreachgraph/payments';
import { planFor } from '@outreachgraph/pipeline';
import { ApiError } from './context';

/** Where somebody whose plan cannot be changed here is sent. */
const SUPPORT = 'support@outreachgraph.com';

/** Why this account cannot buy a plan here, in the words the billing page shows. */
export const PLAN_REFUSALS: Readonly<Record<PlanTermRefusal | 'not_metered', string>> = {
  account_not_active: `This account is not active, so a plan cannot be bought here. Email ${SUPPORT}.`,
  plan_set_by_hand: `The plan on this account was set by OutreachGraph and cannot be changed here. Email ${SUPPORT}.`,
  not_metered: 'This organization is not metered, so there is no plan to buy.',
};

export const NO_PLAN_RECEIPT_EMAIL = 'Your account has no email to send the receipt to.';

export interface PlanPurchaseRow {
  readonly id: string;
  readonly plan_id: string;
  readonly amount_usd: number;
  readonly term_days: number;
  readonly payment_url: string | null;
  readonly status: string;
  readonly paid_until: string | null;
  readonly created_at: string;
}

/** A plan on sale, and what one payment for it would do to this account now. */
export interface PlanOffer {
  readonly id: string;
  readonly name: string;
  readonly priceUsd: number;
  readonly termDays: number;
  readonly prospectsPerMonth: number;
  readonly gridCellsPerMonth: number;
  /** `closed`: this account cannot buy it here; `closedReason` says why. */
  readonly change: 'new' | 'extend' | 'switch' | 'closed';
  /** The paid-until this account would have after paying now. Null when closed. */
  readonly paidUntilAfter: string | null;
  readonly closedReason: string;
}

type AccountRow = { plan: string; status: string; period_ends_at: string | null };

function toAccount(row: AccountRow | undefined): PlanAccount | undefined {
  if (!row) return undefined;
  return {
    plan: String(row.plan),
    status: String(row.status),
    periodEndsAt: row.period_ends_at === null ? null : String(row.period_ends_at),
  };
}

const ACCOUNT_SQL =
  'SELECT plan, status, period_ends_at FROM billing_accounts WHERE organization_id = ?';

async function accountOf(db: Client, organizationId: string): Promise<PlanAccount | undefined> {
  return toAccount(await queryOne<AccountRow>(db, ACCOUNT_SQL, [organizationId]));
}

/** Whole cents, so a price is compared as an integer and not as a float. */
function cents(usd: number): number {
  return Math.round(usd * 100);
}

/**
 * Opens a hosted CoinPay checkout session for one plan term and records our
 * side of it.
 *
 * The amount is the plan's own price from the plan table, never a number from
 * the request. Refused before anything is opened when the plan is not for
 * sale (unknown, Free, or Team, which has no listed price) or when this
 * account's plan is not this code's to change.
 */
export async function startPlanPurchase(
  db: Client,
  coinpay: CoinPayClient,
  input: {
    readonly organizationId: string;
    readonly workspaceId: string;
    readonly userId: string;
    readonly planId: string;
    readonly appUrl: string;
    /** The moment the purchase is opened. Tests pass one. */
    readonly at?: Date;
  },
): Promise<{
  readonly purchaseId: string;
  readonly paymentUrl: string;
  readonly sessionId: string;
  readonly plan: PurchasablePlan;
  readonly termDays: number;
}> {
  const plan = purchasablePlan(input.planId);
  if (!plan) throw ApiError.badRequest(`No such plan for sale: ${input.planId}`);

  const at = input.at ?? new Date();

  // A staff organization is not metered: `planFor` answers before any billing
  // row is read, so a term bought here would change nothing.
  if ((await planFor(db, input.workspaceId, at)).id === 'admin') {
    throw ApiError.conflict(PLAN_REFUSALS.not_metered);
  }

  const decision = nextPlanTerm(await accountOf(db, input.organizationId), plan, at);
  if (!decision.ok) throw ApiError.conflict(PLAN_REFUSALS[decision.reason]);

  const user = await queryOne<{ email: string | null }>(
    db,
    'SELECT email FROM users WHERE id = ?',
    [input.userId],
  );
  const email = user?.email?.trim();
  if (!email) throw ApiError.badRequest(NO_PLAN_RECEIPT_EMAIL);

  const purchaseId = newId('planPurchase');
  const appUrl = input.appUrl.replace(/\/+$/, '');

  const session = await coinpay.createCheckoutSession({
    amountUsd: plan.priceUsd,
    description: `OutreachGraph: ${plan.name} plan, ${PLAN_TERM_DAYS} days`,
    customerEmail: email,
    accountId: input.userId,
    // Read on the way back only to make a support ticket legible. The
    // organization and the plan granted come from the row below.
    metadata: {
      kind: 'plan',
      purchase_id: purchaseId,
      organization_id: input.organizationId,
      workspace_id: input.workspaceId,
      user_id: input.userId,
      plan_id: plan.id,
      term_days: String(PLAN_TERM_DAYS),
    },
    successUrl: `${appUrl}/billing?planPurchase=${purchaseId}#plan`,
    cancelUrl: `${appUrl}/billing?plan=${plan.id}#plan`,
  });

  const stamp = now();

  await db.execute({
    sql: `INSERT INTO plan_purchases (id, organization_id, workspace_id, user_id, plan_id,
          amount_usd, term_days, payment_id, payment_url, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    args: [
      purchaseId,
      input.organizationId,
      input.workspaceId,
      input.userId,
      plan.id,
      plan.priceUsd,
      PLAN_TERM_DAYS,
      session.sessionId,
      session.url,
      stamp,
      stamp,
    ],
  });

  return {
    purchaseId,
    paymentUrl: session.url,
    sessionId: session.sessionId,
    plan,
    termDays: PLAN_TERM_DAYS,
  };
}

type Applied =
  | { readonly kind: 'granted'; readonly plan: PurchasablePlan; readonly paidUntil: string }
  | { readonly kind: 'already' }
  | { readonly kind: 'held'; readonly reason: string };

/**
 * Applies a paid plan purchase to its organization, exactly once.
 *
 * One transaction. It first takes the organization's row, so two payments for
 * one organization are applied one after the other and the second sees the
 * paid-until the first wrote. Then it reads the purchase again inside the
 * lock: `confirmed` means this payment was already applied (CoinPay sends
 * `confirmed` and then `forwarded`, and redelivers either), and nothing is
 * granted a second time. The purchase is marked `confirmed` in the same
 * transaction that changes the billing account, so either both happen or
 * neither does.
 *
 * A paid purchase that must not be applied is held (`needs_review`) instead
 * of granted, with the reason on the row: the plan is no longer for sale, the
 * amount charged or the amount the event states is below the plan's price, or
 * the account's plan is not this code's to change.
 */
async function grantPlanTerm(
  db: Client,
  purchase: { readonly id: string; readonly organization_id: string },
  event: ReadWebhook,
  at: Date,
): Promise<Applied> {
  return withTransaction(db, async (tx) => {
    await tx.execute({
      sql: 'UPDATE organizations SET updated_at = updated_at WHERE id = ?',
      args: [purchase.organization_id],
    });

    const current = await tx.execute({
      sql: 'SELECT plan_id, amount_usd, status, review_reason FROM plan_purchases WHERE id = ?',
      args: [purchase.id],
    });
    const row = current.rows[0];
    if (!row) throw new Error(`plan purchase ${purchase.id} vanished while it was being applied`);

    const status = String(row.status);
    if (status === 'confirmed') return { kind: 'already' };
    if (status === 'needs_review') {
      return { kind: 'held', reason: String(row.review_reason ?? 'held earlier') };
    }

    const hold = async (reason: string): Promise<Applied> => {
      await tx.execute({
        sql: `UPDATE plan_purchases SET status = 'needs_review', review_reason = ?, updated_at = ?
               WHERE id = ?`,
        args: [reason, now(), purchase.id],
      });
      return { kind: 'held', reason };
    };

    const plan = purchasablePlan(String(row.plan_id));
    if (!plan) return hold(`plan ${String(row.plan_id)} is not for sale`);

    const price = cents(plan.priceUsd);
    const charged = Number(row.amount_usd);
    if (!Number.isFinite(charged) || cents(charged) < price) {
      return hold(
        `charged $${String(row.amount_usd)}, the ${plan.name} plan costs $${plan.priceUsd}`,
      );
    }
    if (event.amountUsd !== undefined && cents(event.amountUsd) < price) {
      return hold(`paid $${event.amountUsd}, the ${plan.name} plan costs $${plan.priceUsd}`);
    }

    const stored = await tx.execute({ sql: ACCOUNT_SQL, args: [purchase.organization_id] });
    const account = toAccount(stored.rows[0] as unknown as AccountRow | undefined);

    const decision = nextPlanTerm(account, plan, at);
    if (!decision.ok) return hold(decision.reason);

    const stamp = now();

    if (account) {
      await tx.execute({
        // An extended term keeps the start it had; a new or switched one starts now.
        sql: `UPDATE billing_accounts
                 SET plan = ?, status = 'active', period_ends_at = ?,
                     period_started_at = COALESCE(?, period_started_at), updated_at = ?
               WHERE organization_id = ?`,
        args: [
          decision.planId,
          decision.paidUntil,
          decision.change === 'extend' ? null : at.toISOString(),
          stamp,
          purchase.organization_id,
        ],
      });
    } else {
      await tx.execute({
        sql: `INSERT INTO billing_accounts (id, organization_id, plan, status, period_started_at,
              period_ends_at, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`,
        args: [
          newId('billingAccount'),
          purchase.organization_id,
          decision.planId,
          at.toISOString(),
          decision.paidUntil,
          stamp,
          stamp,
        ],
      });
    }

    const claimed = await tx.execute({
      sql: `UPDATE plan_purchases SET status = 'confirmed', paid_until = ?, updated_at = ?
             WHERE id = ? AND status NOT IN ('confirmed', 'needs_review')`,
      args: [decision.paidUntil, stamp, purchase.id],
    });
    // Cannot happen under the lock above. If it does, undo the account change
    // rather than leave a term nobody can account for.
    if (claimed.rowsAffected !== 1) {
      throw new Error(`plan purchase ${purchase.id} changed while it was being applied`);
    }

    return { kind: 'granted', plan, paidUntil: decision.paidUntil };
  });
}

/**
 * The plan half of the CoinPay callback.
 *
 * Called by `handleCoinPayWebhook` only after it has verified the signature,
 * with the event it read. Returns null when the payment is not a plan
 * purchase, so the caller can go on to say "unknown payment".
 */
export async function applyPlanPayment(
  db: Client,
  event: ReadWebhook,
  options: {
    /** What to record for an event that is not a payment yet (detected, failed, expired). */
    readonly unpaidStatus: string;
    /** The moment the payment is applied. Tests pass one. */
    readonly at?: Date;
  },
): Promise<{
  readonly handled: boolean;
  readonly credited: boolean;
  readonly detail: string;
} | null> {
  for (const ref of event.refs) {
    const purchase = await queryOne<{ id: string; organization_id: string; status: string }>(
      db,
      'SELECT id, organization_id, status FROM plan_purchases WHERE payment_id = ?',
      [ref],
    );
    if (!purchase) continue;

    if (!event.paid) {
      await db.execute({
        sql: `UPDATE plan_purchases SET status = ?, updated_at = ?
               WHERE id = ? AND status NOT IN ('confirmed', 'needs_review')`,
        args: [options.unpaidStatus, now(), purchase.id],
      });
      return { handled: true, credited: false, detail: `recorded ${event.type || event.status}` };
    }

    const applied = await grantPlanTerm(db, purchase, event, options.at ?? new Date());

    if (applied.kind === 'already') {
      return { handled: true, credited: false, detail: 'plan payment already applied' };
    }

    if (applied.kind === 'held') {
      // Money arrived and no plan was granted. That needs a person, so it is
      // said where a person will see it, and the callback still answers 200:
      // a retry would not change the answer.
      console.error(`plan purchase ${purchase.id} held for review: ${applied.reason}`);
      return {
        handled: true,
        credited: false,
        detail: `plan payment held for review: ${applied.reason}`,
      };
    }

    return {
      handled: true,
      credited: false,
      detail: `${applied.plan.name} plan paid until ${applied.paidUntil} for ${purchase.organization_id}`,
    };
  }

  return null;
}

/** What the billing screen needs about plans, in one round trip. */
export async function planBillingOverview(
  db: Client,
  input: { readonly organizationId: string; readonly workspaceId: string; readonly at?: Date },
): Promise<{
  /** The end of the paid term in force now, or null when there is none. */
  readonly paidUntil: string | null;
  readonly offers: readonly PlanOffer[];
  readonly purchases: readonly PlanPurchaseRow[];
}> {
  const at = input.at ?? new Date();

  const [account, effective, purchases] = await Promise.all([
    accountOf(db, input.organizationId),
    planFor(db, input.workspaceId, at),
    db.execute({
      sql: `SELECT id, plan_id, amount_usd, term_days, payment_url, status, paid_until, created_at
              FROM plan_purchases WHERE organization_id = ?
             ORDER BY created_at DESC LIMIT 10`,
      args: [input.organizationId],
    }),
  ]);

  const notMetered = effective.id === 'admin';

  const offers = purchasablePlans().map((plan): PlanOffer => {
    const decision = nextPlanTerm(account, plan, at);
    const closedReason = notMetered
      ? PLAN_REFUSALS.not_metered
      : decision.ok
        ? ''
        : PLAN_REFUSALS[decision.reason];

    return {
      id: plan.id,
      name: plan.name,
      priceUsd: plan.priceUsd,
      termDays: PLAN_TERM_DAYS,
      prospectsPerMonth: plan.prospectsPerMonth,
      gridCellsPerMonth: plan.gridCellsPerMonth,
      change: closedReason || !decision.ok ? 'closed' : decision.change,
      paidUntilAfter: closedReason || !decision.ok ? null : decision.paidUntil,
      closedReason,
    };
  });

  return {
    paidUntil: notMetered ? null : paidUntil(account, at),
    offers,
    purchases: purchases.rows.map((row) => ({
      id: String(row.id),
      plan_id: String(row.plan_id),
      amount_usd: Number(row.amount_usd),
      term_days: Number(row.term_days),
      payment_url: row.payment_url === null ? null : String(row.payment_url),
      status: String(row.status),
      paid_until: row.paid_until === null ? null : String(row.paid_until),
      created_at: String(row.created_at),
    })),
  };
}
