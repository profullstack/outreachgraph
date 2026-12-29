/**
 * What the public pricing page shows, built from the plan table.
 *
 * Every name, price and allowance comes from `PLANS` in `@outreachgraph/domain`,
 * the same table the meter reads (`planFor`, `budgetStatus`), and the length of
 * a term is `PLAN_TERM_DAYS` from the same file. Nothing here is a typed
 * number, so a plan changed there changes on the page in the same commit.
 *
 * The lines under each price are the two monthly allowances, because those
 * are what the meter enforces. `Plan` also carries `autopilot`, `api` and
 * `seats`, and nothing in the app gates on them yet, so the page does not
 * print them: a pricing page must not promise a difference the product does
 * not make.
 */

import { PLAN_IDS, PLAN_TERM_DAYS, PLANS, type Plan } from '@outreachgraph/domain';

/** The address the site already publishes as its contact (`lib/crawl-gateway.ts`). */
export const SUPPORT_EMAIL = 'support@outreachgraph.com';

/** Sign in and create account are one page; it returns to a same-origin `next`. */
const SIGN_IN_PATH = '/login';
const BILLING_PATH = '/billing';
/** Where a signed-in session lands, as the sign-in page and the landing page have it. */
const APP_PATH = '/inbox';

export interface PricingCta {
  /** `start`: the free plan. `buy`: a plan with a price. `contact`: no listed price. */
  readonly kind: 'start' | 'buy' | 'contact';
  readonly label: string;
  readonly href: string;
}

export interface PricingPlan {
  readonly id: Plan['id'];
  readonly name: string;
  /** `Plan.priceUsd` untouched: whole US dollars for one term, or null. */
  readonly priceUsd: number | null;
  /** `$29`, or `Contact us` when the plan has no listed price. */
  readonly price: string;
  /** The words after the price: `for 30 days`, `no payment`, or `for a price`. */
  readonly priceNote: string;
  readonly includes: readonly string[];
  readonly cta: PricingCta;
}

const count = (value: number) => value.toLocaleString('en-US');

/** `$29`, or `Contact us` for a plan whose price is null. Never an invented number. */
export function priceLabel(plan: Plan): string {
  return plan.priceUsd === null ? 'Contact us' : `$${count(plan.priceUsd)}`;
}

/**
 * The words after the price. A plan with a price is one payment for one term
 * of `PLAN_TERM_DAYS` days, not a subscription, and the page says which.
 */
export function priceNote(plan: Plan): string {
  if (plan.priceUsd === null) return 'for a price';
  if (plan.priceUsd === 0) return 'no payment';
  return `for ${PLAN_TERM_DAYS} days`;
}

/**
 * What a plan covers: the two allowances the meter enforces, and only those.
 * Both are counted per calendar month (UTC), whatever day a term started.
 */
export function planIncludes(plan: Plan): string[] {
  return [
    `Up to ${count(plan.prospectsPerMonth)} unique prospects contacted per calendar month`,
    `Up to ${count(plan.gridCellsPerMonth)} research answers per calendar month`,
  ];
}

/**
 * Where a plan's button goes.
 *
 * A plan with a price goes to the billing page, through sign-in for a visitor
 * with no session: `/login` validates `next` and returns there. The billing
 * page reads `?plan=`, shows that plan with its price and a pay button, and
 * the payment runs on the CoinPay checkout the credit packs use. A plan with
 * no price is an email to the address the site already publishes.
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

/** The length of one paid term in days, for the page's own sentences. */
export const TERM_DAYS = PLAN_TERM_DAYS;

/** Every plan on the page, in the order `PLAN_IDS` lists them. */
export function pricingPlans(signedIn = false): PricingPlan[] {
  return PLAN_IDS.map((id) => {
    const plan = PLANS[id];
    return {
      id: plan.id,
      name: plan.name,
      priceUsd: plan.priceUsd,
      price: priceLabel(plan),
      priceNote: priceNote(plan),
      includes: planIncludes(plan),
      cta: planCta(plan, signedIn),
    };
  });
}

/** The page's meta description: each plan and its price, from the same table. */
export function pricingDescription(): string {
  const plans = PLAN_IDS.map((id) => {
    const plan = PLANS[id];
    if (plan.priceUsd === null) return `${plan.name} (contact us)`;
    if (plan.priceUsd === 0) return `${plan.name} ${priceLabel(plan)}`;
    return `${plan.name} ${priceLabel(plan)} ${priceNote(plan)}`;
  });
  return `OutreachGraph plans and prices in US dollars: ${plans.join(', ')}. One payment per term, nothing renews on its own.`;
}
