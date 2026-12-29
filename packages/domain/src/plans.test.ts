/**
 * Plan terms: what is in force, and what a payment does.
 *
 * These are the rules money rides on, so they are pinned without a database.
 * A plan is a prepaid term that nothing renews; the two ways to get that wrong
 * are a term that never ends and a payment that buys more than it paid for.
 */

import { describe, expect, test } from 'bun:test';
import {
  PLAN_IDS,
  PLAN_TERM_DAYS,
  PLANS,
  effectivePlan,
  nextPlanTerm,
  paidUntil,
  purchasablePlan,
  purchasablePlans,
  type PlanAccount,
  type PlanTermDecision,
} from './plans';

const AT = new Date('2026-08-18T12:00:00.000Z');
const DAY = 86_400_000;
const TERM = PLAN_TERM_DAYS * DAY;

const iso = (ms: number) => new Date(ms).toISOString();
const inDays = (days: number) => iso(AT.getTime() + days * DAY);

const account = (plan: string, periodEndsAt: string | null, status = 'active'): PlanAccount => ({
  plan,
  status,
  periodEndsAt,
});

const solo = purchasablePlan('solo');
const pro = purchasablePlan('pro');
if (!solo || !pro)
  throw new Error('Solo and Pro must be for sale for these tests to mean anything');

describe('purchasablePlan', () => {
  test('is exactly the plans with a price above zero', () => {
    const expected = PLAN_IDS.filter((id) => (PLANS[id].priceUsd ?? 0) > 0);
    expect(purchasablePlans().map((plan) => plan.id)).toEqual(expected);
    expect(expected).toEqual(['solo', 'pro']);
  });

  test('refuses Free, a plan with no price, and anything that is not a plan', () => {
    expect(purchasablePlan('free')).toBeUndefined();
    expect(PLANS.team.priceUsd).toBeNull();
    expect(purchasablePlan('team')).toBeUndefined();
    expect(purchasablePlan('admin')).toBeUndefined();
    expect(purchasablePlan('enterprise')).toBeUndefined();
    expect(purchasablePlan('')).toBeUndefined();
    // Keys every object has are not plans.
    expect(purchasablePlan('constructor')).toBeUndefined();
    expect(purchasablePlan('__proto__')).toBeUndefined();
    expect(purchasablePlan('toString')).toBeUndefined();
  });

  test('a term is thirty days', () => {
    expect(PLAN_TERM_DAYS).toBe(30);
  });
});

describe('effectivePlan', () => {
  test('no billing account is Free', () => {
    expect(effectivePlan(undefined, AT).id).toBe('free');
  });

  test('a paid term that is still running is the plan', () => {
    expect(effectivePlan(account('solo', inDays(1)), AT).id).toBe('solo');
    expect(effectivePlan(account('pro', iso(AT.getTime() + 1)), AT).id).toBe('pro');
  });

  test('a paid term that has ended is Free', () => {
    expect(effectivePlan(account('pro', inDays(-1)), AT).id).toBe('free');
    expect(effectivePlan(account('solo', iso(AT.getTime() - 1)), AT).id).toBe('free');
  });

  test('the term ends at its paid-until, not after it', () => {
    expect(effectivePlan(account('pro', AT.toISOString()), AT).id).toBe('free');
  });

  test('an end date that cannot be read is Free, not forever', () => {
    expect(effectivePlan(account('pro', 'soon'), AT).id).toBe('free');
    expect(effectivePlan(account('pro', ''), AT).id).toBe('free');
  });

  test('a plan with no end date keeps its plan, as it did before terms existed', () => {
    expect(effectivePlan(account('pro', null), AT).id).toBe('pro');
    expect(effectivePlan(account('team', null), AT).id).toBe('team');
  });

  test('an account that is not active is Free even inside its term', () => {
    expect(effectivePlan(account('pro', inDays(10), 'past_due'), AT).id).toBe('free');
  });

  test('an unknown plan name is Free', () => {
    expect(effectivePlan(account('enterprise', inDays(10)), AT).id).toBe('free');
  });
});

describe('paidUntil', () => {
  test('is the end of a running paid term and nothing else', () => {
    expect(paidUntil(account('solo', inDays(3)), AT)).toBe(inDays(3));
    expect(paidUntil(undefined, AT)).toBeNull();
    expect(paidUntil(account('solo', inDays(-3)), AT)).toBeNull();
    expect(paidUntil(account('solo', null), AT)).toBeNull();
    expect(paidUntil(account('free', inDays(3)), AT)).toBeNull();
    expect(paidUntil(account('solo', inDays(3), 'suspended'), AT)).toBeNull();
  });
});

describe('nextPlanTerm', () => {
  test('with no term running, the plan starts now and runs thirty days', () => {
    const expected: PlanTermDecision = {
      ok: true,
      change: 'new',
      planId: 'solo',
      paidUntil: iso(AT.getTime() + TERM),
    };
    expect(nextPlanTerm(undefined, solo, AT)).toEqual(expected);
    expect(nextPlanTerm(account('free', null), solo, AT)).toEqual(expected);
    // A term that ended is no term: the new one starts now, not at the old end.
    expect(nextPlanTerm(account('solo', inDays(-5)), solo, AT)).toEqual(expected);
    expect(nextPlanTerm(account('pro', inDays(-5)), solo, AT)).toEqual(expected);
  });

  test('paying again for the running plan extends from its end, not from now', () => {
    const decision = nextPlanTerm(account('solo', inDays(12)), solo, AT);
    expect(decision).toEqual({
      ok: true,
      change: 'extend',
      planId: 'solo',
      paidUntil: iso(AT.getTime() + 12 * DAY + TERM),
    });
  });

  test('buying Pro on Solo switches now and carries the unused Solo time at its value', () => {
    const decision = nextPlanTerm(account('solo', inDays(15)), pro, AT);
    const carried = Math.floor((15 * DAY * solo.priceUsd) / pro.priceUsd);

    expect(decision).toEqual({
      ok: true,
      change: 'switch',
      planId: 'pro',
      paidUntil: iso(AT.getTime() + TERM + carried),
    });
    // Fewer Pro days than the Solo days given up, because Pro costs more.
    expect(carried).toBeLessThan(15 * DAY);
    expect(carried).toBeGreaterThan(0);
  });

  test('a cheaper plan never buys the dearer plan at the cheaper price', () => {
    // Three Solo terms stacked, then one Pro payment. Carried day for day this
    // would be 120 days of Pro for one Pro payment and three Solo payments.
    let current = account('free', null);
    for (let i = 0; i < 3; i += 1) {
      const step = nextPlanTerm(current, solo, AT);
      if (!step.ok) throw new Error('expected a term');
      current = account(step.planId, step.paidUntil);
    }
    expect(current.periodEndsAt).toBe(iso(AT.getTime() + 3 * TERM));

    const switched = nextPlanTerm(current, pro, AT);
    if (!switched.ok) throw new Error('expected a term');

    const paid = 3 * solo.priceUsd + pro.priceUsd;
    const proDays = (Date.parse(switched.paidUntil) - AT.getTime()) / DAY;
    // What was paid, at the Pro price, in days. Never more than that.
    expect(proDays).toBeLessThanOrEqual((paid / pro.priceUsd) * PLAN_TERM_DAYS);
    expect(proDays).toBeGreaterThan(PLAN_TERM_DAYS);
  });

  test('buying Solo on Pro switches now and carries the unused Pro time at its value', () => {
    const decision = nextPlanTerm(account('pro', inDays(10)), solo, AT);
    const carried = Math.floor((10 * DAY * pro.priceUsd) / solo.priceUsd);

    expect(decision).toEqual({
      ok: true,
      change: 'switch',
      planId: 'solo',
      paidUntil: iso(AT.getTime() + TERM + carried),
    });
    expect(carried).toBeGreaterThan(10 * DAY);
  });

  test('refuses an account that is not active', () => {
    expect(nextPlanTerm(account('solo', inDays(5), 'past_due'), solo, AT)).toEqual({
      ok: false,
      reason: 'account_not_active',
    });
    expect(nextPlanTerm(account('free', null, 'suspended'), solo, AT)).toEqual({
      ok: false,
      reason: 'account_not_active',
    });
  });

  test('refuses to overwrite a plan somebody set by hand', () => {
    const refused: PlanTermDecision = { ok: false, reason: 'plan_set_by_hand' };
    // No end date: a payment must not turn it into thirty days.
    expect(nextPlanTerm(account('pro', null), solo, AT)).toEqual(refused);
    expect(nextPlanTerm(account('team', null), pro, AT)).toEqual(refused);
    // A running plan with no listed price cannot be converted.
    expect(nextPlanTerm(account('team', inDays(20)), pro, AT)).toEqual(refused);
    // A name that is not in the plan table.
    expect(nextPlanTerm(account('enterprise', inDays(20)), pro, AT)).toEqual(refused);
  });
});
