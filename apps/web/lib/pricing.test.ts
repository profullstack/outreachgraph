import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PLAN_IDS, PLANS } from '@outreachgraph/domain';
import sitemap from '../app/sitemap';
import { PricingPlans } from '../components/pricing-plans';
import { SUPPORT_EMAIL, planCta, pricingDescription, pricingPlans } from './pricing';

/**
 * The public pricing page, as the server sends it.
 *
 * The cards are rendered to a string with no browser and no script, which is
 * what a signed-out visitor, a crawler and a link preview receive. Every
 * expectation is computed from `PLANS`, never a typed number: the page must
 * quote the table the meter reads, whatever that table says.
 */

const count = (value: number) => value.toLocaleString('en-US');

/** The server HTML of the cards, cut into one piece per plan. */
function renderCards(signedIn = false): { html: string; cards: Map<string, string> } {
  const html = renderToStaticMarkup(createElement(PricingPlans, { plans: pricingPlans(signedIn) }));
  const cards = new Map<string, string>();
  for (const piece of html.split('<li data-plan="').slice(1)) {
    cards.set(piece.slice(0, piece.indexOf('"')), piece);
  }
  return { html, cards };
}

/** The `href` of the one button in a card. */
function buttonHref(card: string): string {
  const match = /<a href="([^"]*)" data-cta="[a-z]+"/.exec(card);
  if (!match?.[1]) throw new Error('card has no button');
  return match[1];
}

const paid = PLAN_IDS.filter((id) => (PLANS[id].priceUsd ?? 0) > 0);
const unpriced = PLAN_IDS.filter((id) => PLANS[id].priceUsd === null);

describe('public pricing page', () => {
  test('every plan in the domain list is in the server HTML, in order, with its name and price', () => {
    const { cards } = renderCards();
    expect([...cards.keys()]).toEqual([...PLAN_IDS]);

    for (const id of PLAN_IDS) {
      const plan = PLANS[id];
      const card = cards.get(id) ?? '';
      expect(card).toContain(`>${plan.name}</h2>`);

      if (plan.priceUsd === null) {
        expect(card).toContain('>Contact us</span>');
      } else {
        expect(card).toContain(`>$${count(plan.priceUsd)}</span>`);
        expect(card).toContain('>a month</span>');
      }
    }
  });

  test('each card lists the limits and flags of its own plan object', () => {
    const { cards } = renderCards();

    for (const id of PLAN_IDS) {
      const plan = PLANS[id];
      const card = cards.get(id) ?? '';
      expect(card).toContain(
        `>Up to ${count(plan.prospectsPerMonth)} unique prospects contacted a month</li>`,
      );
      expect(card).toContain(
        `>Up to ${count(plan.gridCellsPerMonth)} research answers a month</li>`,
      );
      expect(card).toContain(
        plan.autopilot
          ? '>Autopilot (unattended sending)</li>'
          : '>No autopilot (unattended sending)</li>',
      );
      expect(card).toContain(plan.api ? '>API access</li>' : '>No API access</li>');
      expect(card).toContain(
        plan.seats === 1 ? '>1 seat</li>' : `>${count(plan.seats)} seats</li>`,
      );
    }
  });

  test('every paid plan has a buy link: sign in, then billing with that plan', () => {
    const { cards } = renderCards();
    expect(paid.length).toBeGreaterThan(0);

    for (const id of paid) {
      const card = cards.get(id) ?? '';
      const href = buttonHref(card);
      expect(card).toContain('data-cta="buy"');
      expect(href).toBe(`/login?next=${encodeURIComponent(`/billing?plan=${id}`)}`);

      // What /login reads back: a path on this site, which is all it accepts.
      const next = new URL(href, 'https://outreachgraph.com').searchParams.get('next');
      expect(next).toBe(`/billing?plan=${id}`);
    }
  });

  test('with a session the buy link goes straight to billing', () => {
    const { cards } = renderCards(true);
    for (const id of paid) {
      expect(buttonHref(cards.get(id) ?? '')).toBe(`/billing?plan=${id}`);
    }
    expect(planCta(PLANS.free, true).href).toBe('/inbox');
  });

  test('the free plan starts at sign-in and is not a buy link', () => {
    const { cards } = renderCards();
    const card = cards.get('free') ?? '';
    expect(PLANS.free.priceUsd).toBe(0);
    expect(card).toContain('data-cta="start"');
    expect(buttonHref(card)).toBe('/login');
  });

  test('a plan with no price says Contact us and links the address the site publishes', () => {
    const { cards } = renderCards();

    for (const id of unpriced) {
      const card = cards.get(id) ?? '';
      expect(card).toContain('>Contact us</span>');
      // No invented number where the price would be.
      expect(card).not.toMatch(/\$\d/);
      expect(card).toContain('data-cta="contact"');
      expect(buttonHref(card)).toStartWith(`mailto:${SUPPORT_EMAIL}?subject=`);
      expect(card).toContain(`>${SUPPORT_EMAIL}</p>`);
    }

    // The same address the crawl gateway gives as the site's contact.
    const gateway = readFileSync(join(import.meta.dir, 'crawl-gateway.ts'), 'utf8');
    expect(gateway).toContain(`contact: 'mailto:${SUPPORT_EMAIL}'`);
  });

  test('the meta description names every plan with its price', () => {
    const description = pricingDescription();
    for (const id of PLAN_IDS) {
      const plan = PLANS[id];
      expect(description).toContain(
        plan.priceUsd === null
          ? `${plan.name} (contact us)`
          : `${plan.name} $${count(plan.priceUsd)} a month`,
      );
    }
  });

  test('/pricing is in the sitemap', () => {
    const paths = sitemap().map((entry) => new URL(entry.url).pathname);
    expect(paths).toContain('/pricing');
  });

  test('the copy has no em dash', () => {
    const page = readFileSync(
      join(import.meta.dir, '..', 'app', '(marketing)', 'pricing', 'page.tsx'),
      'utf8',
    );
    expect(renderCards().html).not.toContain('\u2014');
    expect(pricingDescription()).not.toContain('\u2014');
    expect(page).not.toContain('\u2014');
  });
});
