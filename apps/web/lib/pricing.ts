/**
 * What the public pricing page shows, built from the plan table.
 *
 * Every name, price and allowance comes from `PLANS` in `@outreachgraph/domain`,
 * the same table the meter reads (`planFor`, `budgetStatus`). Nothing here is a
 * typed number, so a plan changed there changes on the page in the same commit.
 *
 * The lines under each price are the fields of the plan object and nothing
 * else. A feature that is not a field of `Plan` is not listed.
 */

import { PLAN_IDS, PLANS, type Plan } from '@outreachgraph/domain';

/** The address the site already publishes as its contact (`lib/crawl-gateway.ts`). */
export const SUPPORT_EMAIL = 'support@outreachgraph.com';

/** Sign in and create account are one page; it returns to a same-origin `next`. */
const SIGN_IN_PATH = '/login';
const BILLING_PATH = '/billing';
/** Where a signed-in session lands, as the sign-in page and the landing page have it. */
const APP_PATH = '/inbox';

export interface PricingLine {
  readonly text: string;
  /** False for a plan flag that is off, so the page can mute the line. */
  readonly included: boolean;
}

export interface PricingCta {
  /** `start`: the free plan. `buy`: a plan with a price. `contact`: no listed price. */
  readonly kind: 'start' | 'buy' | 'contact';
  readonly label: string;
  readonly href: string;
}

export interface PricingPlan {
  readonly id: Plan['id'];
  readonly name: string;
  /** `Plan.priceUsd` untouched: whole US dollars a month, or null. */
  readonly priceUsd: number | null;
  /** `$29`, or `Contact us` when the plan has no listed price. */
  readonly price: string;
  /** The words after the price: `a month`, or `for a price`. */
  readonly priceNote: string;
  readonly includes: readonly PricingLine[];
  readonly cta: PricingCta;
}

const count = (value: number) => value.toLocaleString('en-US');

/** `$29`, or `Contact us` for a plan whose price is null. Never an invented number. */
export function priceLabel(plan: Plan): string {
  return plan.priceUsd === null ? 'Contact us' : `$${count(plan.priceUsd)}`;
}

/** One line per field of the plan object, in the order the interface declares them. */
export function planIncludes(plan: Plan): PricingLine[] {
  return [
    {
      text: `Up to ${count(plan.prospectsPerMonth)} unique prospects contacted a month`,
      included: true,
    },
    { text: `Up to ${count(plan.gridCellsPerMonth)} research answers a month`, included: true },
    {
      text: plan.autopilot ? 'Autopilot (unattended sending)' : 'No autopilot (unattended sending)',
      included: plan.autopilot,
    },
    { text: plan.api ? 'API access' : 'No API access', included: plan.api },
    { text: plan.seats === 1 ? '1 seat' : `${count(plan.seats)} seats`, included: true },
  ];
}

/**
 * Where a plan's button goes.
 *
 * A plan with a price goes to the billing page, through sign-in for a visitor
 * with no session: `/login` validates `next` and returns there. A plan with
 * no price is an email to the address the site already publishes.
 *
 * The plan id rides along as `?plan=`, and today nothing reads it. The
 * billing page shows the current plan and sells prospect credits and Team
 * Inbox; it has no plan checkout, and no route writes `billing_accounts.plan`.
 * The link is the entry point for one, so this page will not need to change
 * when billing learns to act on `plan`.
 */
export function planCta(plan: Plan, signedIn = false): PricingCta {
  if (plan.priceUsd === null) {
    const subject = encodeURIComponent(`OutreachGraph ${plan.name} plan`);
    return {
      kind: 'contact',
      label: 'Email us',
      href: `mailto:${SUPPORT_EMAIL}?subject=${subject}`,
    };
  }

  if (plan.priceUsd === 0) {
    return { kind: 'start', label: 'Start free', href: signedIn ? APP_PATH : SIGN_IN_PATH };
  }

  const billing = `${BILLING_PATH}?plan=${encodeURIComponent(plan.id)}`;
  return {
    kind: 'buy',
    label: `Get ${plan.name}`,
    href: signedIn ? billing : `${SIGN_IN_PATH}?next=${encodeURIComponent(billing)}`,
  };
}

/** Every purchasable plan, in the order `PLAN_IDS` lists them. */
export function pricingPlans(signedIn = false): PricingPlan[] {
  return PLAN_IDS.map((id) => {
    const plan = PLANS[id];
    return {
      id: plan.id,
      name: plan.name,
      priceUsd: plan.priceUsd,
      price: priceLabel(plan),
      priceNote: plan.priceUsd === null ? 'for a price' : 'a month',
      includes: planIncludes(plan),
      cta: planCta(plan, signedIn),
    };
  });
}

/** The page's meta description: each plan and its price, from the same table. */
export function pricingDescription(): string {
  const plans = PLAN_IDS.map((id) => {
    const plan = PLANS[id];
    return plan.priceUsd === null
      ? `${plan.name} (contact us)`
      : `${plan.name} ${priceLabel(plan)} a month`;
  });
  return `OutreachGraph plans and prices in US dollars: ${plans.join(', ')}.`;
}
