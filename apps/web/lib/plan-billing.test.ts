import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PLAN_TERM_DAYS, PLANS, purchasablePlans } from '@outreachgraph/domain';
import { PlanBilling } from '../components/plan-billing';
import type { BillingView, PlanOfferView, PlanPurchaseView } from './api';
import {
  billingSignInHref,
  planPayLabel,
  planReturnNotice,
  selectedPlanOffer,
  utcDay,
} from './plan-billing';
import { SUPPORT_EMAIL, planCta } from './pricing';

/**
 * The plan section of /billing, as the server sends it.
 *
 * `/billing?plan=solo` is where the public pricing page sends a buyer, so the
 * page they land on has to show that plan, its price and a pay button, and it
 * has to ignore a `plan` it does not sell. Prices are taken from the plan
 * table here too: the fixture is built from `PLANS`, as the API builds it.
 */

const AFTER = '2026-09-17T12:00:00.000Z';

/** The offers as `GET /billing` sends them, for an account with no term running. */
function offers(change: PlanOfferView['change'] = 'new'): PlanOfferView[] {
  return purchasablePlans().map((plan) => ({
    id: plan.id,
    name: plan.name,
    priceUsd: plan.priceUsd,
    termDays: PLAN_TERM_DAYS,
    prospectsPerMonth: plan.prospectsPerMonth,
    gridCellsPerMonth: plan.gridCellsPerMonth,
    change,
    paidUntilAfter: change === 'closed' ? null : AFTER,
    closedReason: change === 'closed' ? 'The plan on this account cannot be changed here.' : '',
  }));
}

function billing(overrides: Partial<BillingView> = {}): BillingView {
  return {
    plan: {
      id: 'free',
      name: PLANS.free.name,
      prospectsPerMonth: PLANS.free.prospectsPerMonth,
      paidUntil: null,
    },
    usage: { prospectsContacted: 0, gridCells: 0 },
    credits: { granted: 0, spent: 0, remaining: 0 },
    onCredits: false,
    exhausted: false,
    packs: [],
    purchases: [],
    canPurchase: true,
    planOffers: offers(),
    planPurchases: [],
    canBuyPlan: true,
    ...overrides,
  };
}

function render(view: BillingView, query: { plan?: string | string[]; planPurchase?: string }) {
  return renderToStaticMarkup(createElement(PlanBilling, { billing: view, ...query }));
}

const count = (value: number) => value.toLocaleString('en-US');

describe('/billing?plan=', () => {
  test('each plan for sale gets its price and a "Pay $X for 30 days" button', () => {
    const sold = purchasablePlans();
    expect(sold.map((plan) => plan.id)).toEqual(['solo', 'pro']);

    for (const plan of sold) {
      const html = render(billing(), { plan: plan.id });
      const label = `Pay $${count(PLANS[plan.id].priceUsd ?? -1)} for ${PLAN_TERM_DAYS} days`;

      expect(html).toContain(`data-selected-plan="${plan.id}"`);
      expect(html).toContain(
        `>${plan.name}: $${count(plan.priceUsd)} for ${PLAN_TERM_DAYS} days</h3>`,
      );
      // The button, with the plan it pays for. One per page.
      expect(html).toContain(`data-pay-plan="${plan.id}"`);
      expect(html).toContain(`>${label}</button>`);
      expect(html.split('<button').length - 1).toBe(1);

      // What it covers, and what paying does, from the offer.
      expect(html).toContain(`Up to ${count(plan.prospectsPerMonth)} unique prospects contacted`);
      expect(html).toContain(`${count(plan.gridCellsPerMonth)} research answers per calendar`);
      expect(html).toContain(
        `This payment starts ${plan.name} today. It runs until 2026-09-17 (UTC).`,
      );
    }
  });

  test('it is the link the public pricing page sends a signed-in buyer to', () => {
    for (const plan of purchasablePlans()) {
      const href = planCta(PLANS[plan.id], true).href;
      const query = new URL(href, 'https://outreachgraph.com').searchParams.get('plan');
      expect(new URL(href, 'https://outreachgraph.com').pathname).toBe('/billing');
      expect(selectedPlanOffer(offers(), query ?? undefined)?.id).toBe(plan.id);
    }
  });

  test('shows the current plan, its paid-until date, and that nothing renews by itself', () => {
    const free = render(billing(), {});
    expect(free).toContain(`data-current-plan="free">${PLANS.free.name}</dd>`);
    expect(free).toContain('data-paid-until="">No paid term</dd>');
    expect(free).toContain(
      `A plan is one payment for ${PLAN_TERM_DAYS} days. Nothing renews on its own and no payment method is stored. When the term ends the account goes back to Free unless you pay again.`,
    );

    const onSolo = billing({
      plan: { id: 'solo', name: PLANS.solo.name, prospectsPerMonth: 250, paidUntil: AFTER },
      planOffers: offers('extend'),
    });
    const paid = render(onSolo, { plan: 'solo' });
    expect(paid).toContain(`data-current-plan="solo">${PLANS.solo.name}</dd>`);
    expect(paid).toContain(
      `data-paid-until="2026-09-17"><time dateTime="${AFTER}">2026-09-17</time> (UTC)</dd>`,
    );
    expect(paid).toContain('Nothing renews on its own');
    expect(paid).toContain('It does not renew by itself.');
    expect(paid).toContain(
      `${PLANS.solo.name} is paid until 2026-09-17. This payment adds ${PLAN_TERM_DAYS} days, to 2026-09-17 (UTC).`,
    );
  });

  test('says what switching plans does before the button', () => {
    const onSolo = billing({
      plan: { id: 'solo', name: PLANS.solo.name, prospectsPerMonth: 250, paidUntil: AFTER },
      planOffers: offers('switch'),
    });
    const html = render(onSolo, { plan: 'pro' });

    expect(html).toContain(
      `This payment switches the plan from ${PLANS.solo.name} to ${PLANS.pro.name} today. The unused ${PLANS.solo.name} time is carried over at its value`,
    );
    expect(html).toContain('data-pay-plan="pro"');
  });

  test('an unknown plan is ignored: no selection and no pay button', () => {
    const plain = render(billing(), {});

    for (const plan of ['team', 'free', 'admin', 'enterprise', '', 'SOLO', 'solo ', '../pro']) {
      const html = render(billing(), { plan });
      expect(html).toBe(plain);
      expect(html).not.toContain('data-selected-plan');
      expect(html).not.toContain('<button');
    }

    // Only the first value of a repeated parameter counts.
    expect(render(billing(), { plan: ['team', 'solo'] })).toBe(plain);
    expect(render(billing(), { plan: ['solo', 'team'] })).toContain('data-selected-plan="solo"');
  });

  test('without a selection it lists the plans to choose from, each at its price', () => {
    const html = render(billing(), {});

    for (const plan of purchasablePlans()) {
      expect(html).toContain(
        `<a href="/billing?plan=${plan.id}#plan" data-choose-plan="${plan.id}"`,
      );
      expect(html).toContain(`$${count(plan.priceUsd)} for ${PLAN_TERM_DAYS} days`);
    }
  });

  test('the Team plan stays contact us, with no price and no button', () => {
    expect(PLANS.team.priceUsd).toBeNull();
    const html = render(billing(), { plan: 'team' });

    expect(html).toContain(
      `For the Team plan, email <a class="underline" href="mailto:${SUPPORT_EMAIL}">`,
    );
    expect(html).not.toContain('data-pay-plan');
    expect(html).not.toContain('data-choose-plan="team"');
  });

  test('somebody who may not buy sees why instead of a button', () => {
    const member = render(billing({ canBuyPlan: false }), { plan: 'solo' });
    expect(member).not.toContain('<button');
    expect(member).toContain('Only an owner or admin can buy a plan.');

    const unconfigured = render(billing({ canBuyPlan: false, canPurchase: false }), {
      plan: 'solo',
    });
    expect(unconfigured).not.toContain('<button');
    expect(unconfigured).toContain('plans are not for sale here');

    const closed = render(billing({ planOffers: offers('closed') }), { plan: 'solo' });
    expect(closed).not.toContain('<button');
    expect(closed).toContain('The plan on this account cannot be changed here.');
  });

  test('coming back from CoinPay says where that payment stands', () => {
    const purchase = (status: string, paidUntil: string | null = null): PlanPurchaseView => ({
      id: 'plp_1',
      plan_id: 'solo',
      amount_usd: PLANS.solo.priceUsd ?? 0,
      term_days: PLAN_TERM_DAYS,
      payment_url: 'https://coinpayportal.com/checkout/cs_1',
      status,
      paid_until: paidUntil,
      created_at: '2026-08-18T12:00:00.000Z',
    });
    const notice = (status: string, id = 'plp_1', paidUntil: string | null = null) =>
      planReturnNotice([purchase(status, paidUntil)], offers(), id, SUPPORT_EMAIL);

    expect(notice('confirmed', 'plp_1', AFTER)).toEqual({
      tone: 'good',
      text: `Payment received. ${PLANS.solo.name} is paid until 2026-09-17 (UTC).`,
    });
    expect(notice('pending')?.tone).toBe('waiting');
    expect(notice('detected')?.tone).toBe('waiting');
    expect(notice('needs_review')?.text).toContain(`Email ${SUPPORT_EMAIL} and quote plp_1.`);
    expect(notice('expired')?.text).toStartWith('That checkout expired.');
    // A purchase id that is not this organization's says nothing.
    expect(notice('confirmed', 'plp_other', AFTER)).toBeUndefined();

    const html = render(billing({ planPurchases: [purchase('pending')] }), {
      planPurchase: 'plp_1',
    });
    expect(html).toContain('data-plan-notice="waiting"');
    // An open payment keeps its link, so a closed tab is not a lost payment.
    expect(html).toContain(
      '<a href="https://coinpayportal.com/checkout/cs_1" class="underline">finish</a>',
    );
  });

  test('a visitor with no session signs in and comes back to the plan they chose', () => {
    for (const plan of purchasablePlans()) {
      const href = billingSignInHref(plan.id);
      // The same link the public pricing page gives a signed-out visitor.
      expect(href).toBe(planCta(PLANS[plan.id], false).href);
      expect(new URL(href, 'https://outreachgraph.com').searchParams.get('next')).toBe(
        `/billing?plan=${plan.id}`,
      );
    }
    expect(billingSignInHref(undefined)).toBe('/login');
    expect(billingSignInHref('')).toBe('/login');
    // Nothing but a plain id is carried through sign-in.
    expect(billingSignInHref('//evil.example')).toBe('/login');
    expect(billingSignInHref('solo&next=//evil.example')).toBe('/login');
    expect(billingSignInHref(['pro', '//evil.example'])).toBe(
      `/login?next=${encodeURIComponent('/billing?plan=pro')}`,
    );
  });

  test('helpers', () => {
    expect(planPayLabel(offers()[0] as PlanOfferView)).toBe(
      `Pay $${count(PLANS.solo.priceUsd ?? -1)} for ${PLAN_TERM_DAYS} days`,
    );
    expect(utcDay('2026-09-17T23:59:59.999Z')).toBe('2026-09-17');
    expect(utcDay(null)).toBe('');
    expect(utcDay('soon')).toBe('');
  });

  test('the copy has no em dash', () => {
    const onSolo = billing({
      plan: { id: 'solo', name: PLANS.solo.name, prospectsPerMonth: 250, paidUntil: AFTER },
      planOffers: offers('switch'),
    });
    expect(render(billing(), { plan: 'solo' })).not.toContain('\u2014');
    expect(render(onSolo, { plan: 'pro' })).not.toContain('\u2014');
  });
});
