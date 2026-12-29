/**
 * The words the billing page uses for plans, as plain functions.
 *
 * The page only renders. What is on sale, what it costs and what a payment
 * would do to this account are all decided by the API (`planOffers` in
 * `GET /billing`, built from the plan table), so nothing here holds a price.
 */

import type { PlanOfferView, PlanPurchaseView } from './api';

type QueryValue = string | string[] | undefined;

const first = (value: QueryValue): string | undefined => (Array.isArray(value) ? value[0] : value);

/**
 * The offer `?plan=` names, or undefined.
 *
 * Matched against the offers the API sent, so only a plan that is really on
 * sale can be selected. Anything else (`team`, `free`, a typo, a path) is
 * ignored and the page renders as if the parameter were not there.
 */
export function selectedPlanOffer(
  offers: readonly PlanOfferView[],
  plan: QueryValue,
): PlanOfferView | undefined {
  const wanted = first(plan);
  if (!wanted) return undefined;
  return offers.find((offer) => offer.id === wanted);
}

/**
 * Where the billing page sends a visitor with no session.
 *
 * Sign-in, and back to billing with the plan they chose when the link named
 * one. Only a short plain id is passed on; anything else goes to sign-in
 * alone. `/login` validates `next` itself and accepts only a path on this site.
 */
export function billingSignInHref(plan: QueryValue): string {
  const wanted = first(plan);
  if (!wanted || !/^[a-z0-9_-]{1,32}$/.test(wanted)) return '/login';
  return `/login?next=${encodeURIComponent(`/billing?plan=${wanted}`)}`;
}

/** The button: the price and the term, both from the offer. */
export function planPayLabel(offer: PlanOfferView): string {
  return `Pay $${offer.priceUsd.toLocaleString('en-US')} for ${offer.termDays} days`;
}

/** An ISO time as its UTC calendar day, `2026-09-17`. Empty when it cannot be read. */
export function utcDay(iso: string | null | undefined): string {
  if (!iso) return '';
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : '';
}

/** What paying for this offer now would do, in one or two sentences. */
export function planEffect(
  offer: PlanOfferView,
  current: { readonly name: string; readonly paidUntil: string | null },
): string {
  const after = utcDay(offer.paidUntilAfter);

  if (offer.change === 'closed') return offer.closedReason;

  if (offer.change === 'extend') {
    return `${offer.name} is paid until ${utcDay(current.paidUntil)}. This payment adds ${offer.termDays} days, to ${after} (UTC).`;
  }

  if (offer.change === 'switch') {
    return `This payment switches the plan from ${current.name} to ${offer.name} today. The unused ${current.name} time is carried over at its value, so ${offer.name} runs until ${after} (UTC).`;
  }

  return `This payment starts ${offer.name} today. It runs until ${after} (UTC).`;
}

export interface PlanReturnNotice {
  readonly tone: 'good' | 'waiting' | 'problem';
  readonly text: string;
}

/**
 * What to say to somebody coming back from CoinPay (`?planPurchase=<id>`).
 *
 * Read from the purchase the API lists for this organization, never from the
 * link: a purchase id that is not in the list says nothing at all.
 */
export function planReturnNotice(
  purchases: readonly PlanPurchaseView[],
  offers: readonly PlanOfferView[],
  purchaseId: QueryValue,
  supportEmail: string,
): PlanReturnNotice | undefined {
  const wanted = first(purchaseId);
  if (!wanted) return undefined;

  const purchase = purchases.find((candidate) => candidate.id === wanted);
  if (!purchase) return undefined;

  const name = offers.find((offer) => offer.id === purchase.plan_id)?.name ?? purchase.plan_id;

  if (purchase.status === 'confirmed') {
    return {
      tone: 'good',
      text: `Payment received. ${name} is paid until ${utcDay(purchase.paid_until)} (UTC).`,
    };
  }

  if (purchase.status === 'needs_review') {
    return {
      tone: 'problem',
      text: `Payment received, but the plan was not applied. Email ${supportEmail} and quote ${purchase.id}.`,
    };
  }

  if (purchase.status === 'expired' || purchase.status === 'failed') {
    return {
      tone: 'problem',
      text: `That checkout ${purchase.status}. The plan was not changed. You can open a new one below.`,
    };
  }

  return {
    tone: 'waiting',
    text: 'Waiting for CoinPay to confirm your payment. The plan changes when it does. Reload this page in a minute.',
  };
}
