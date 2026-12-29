/**
 * Buying a plan term over the credit-pack rail, and the webhook that grants it.
 *
 * A plan is thirty prepaid days. The claims pinned here are the ones that cost
 * money when they are wrong: the session asks for exactly the plan's price, a
 * term is granted only by a signed and paid event, a payment is applied once
 * however often it is delivered, an underpaid or unknown plan is never
 * granted, and the term ends by itself.
 *
 * Every price and limit is read from the plan table, never typed.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import type { Hono } from 'hono';
import { PLAN_TERM_DAYS, PLANS, purchasablePlan, purchasablePlans } from '@outreachgraph/domain';
import { now, queryAll, queryOne } from '@outreachgraph/db';
import { CoinPayClient, readWebhookEvent } from '@outreachgraph/payments';
import { creditsFor, planFor } from '@outreachgraph/pipeline';
import { createApp } from './app';
import { handleCoinPayWebhook } from './billing';
import { ApiError, type AppEnv, type RequestActor } from './context';
import { PLAN_REFUSALS, planBillingOverview, startPlanPurchase } from './plan-billing';
import { seedDatabase, SEED, type SeededDatabase } from './test-seed';

let seeded: SeededDatabase | undefined;

afterEach(() => {
  seeded?.cleanup();
  seeded = undefined;
});

type Db = SeededDatabase['db'];
type SessionBody = Record<string, unknown>;

const SECRET = 'whsec_test_secret';
const APP_URL = 'https://outreachgraph.com';
const DAY = 86_400_000;
const TERM = PLAN_TERM_DAYS * DAY;

/** A fixed clock for the term arithmetic. Signatures still use the real one. */
const AT = new Date('2026-08-18T12:00:00.000Z');
const later = (days: number) => new Date(AT.getTime() + days * DAY);
const iso = (ms: number) => new Date(ms).toISOString();

const solo = purchasablePlan('solo');
const pro = purchasablePlan('pro');
if (!solo || !pro)
  throw new Error('Solo and Pro must be for sale for these tests to mean anything');

const OWNER: RequestActor = {
  userId: SEED.userId,
  workspaceId: SEED.workspaceId,
  organizationId: SEED.organizationId,
  role: 'owner',
  credential: 'session',
};

/** A client that records each session body, mints its own ids and reaches no network. */
function recordingClient(bodies: SessionBody[] = []): CoinPayClient {
  const stub = new CoinPayClient({ apiKey: 'key', businessId: 'biz', webhookSecret: SECRET });

  stub.createCheckoutSession = async (input) => {
    bodies.push(stub.checkoutSessionBody(input));
    const sessionId = `cs_plan_${bodies.length}`;
    return {
      sessionId,
      url: `https://coinpayportal.com/checkout/${sessionId}`,
      status: 'open',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
  };

  return stub;
}

/** Signs a body the way CoinPayPortal does: `t=<unix>,v1=<hex hmac of t.body>`. */
async function sign(body: string, secret = SECRET): Promise<string> {
  const at = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${at}.${body}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `t=${at},v1=${hex}`;
}

/**
 * A nested CoinPay event for a hosted checkout session. `extra` is merged into
 * `data`, which is where CoinPay puts `amount` and `amount_usd` when it sends
 * them.
 */
function sessionEvent(
  sessionId: string,
  status: string,
  extra: Record<string, unknown> = {},
  paymentId = 'pay_real',
): string {
  return JSON.stringify({
    id: `evt_${paymentId}_${status}`,
    type: `payment.${status}`,
    business_id: 'biz',
    created_at: new Date().toISOString(),
    data: {
      payment_id: paymentId,
      status,
      checkout_session_id: sessionId,
      customer_email: 'owner@example.com',
      account_id: SEED.userId,
      property: 'outreachgraph.com',
      // Deliberately wrong: the row decides who is granted what, never this.
      metadata: { kind: 'plan', organization_id: 'org_somebody_else', plan_id: 'pro' },
      ...extra,
    },
  });
}

/** Delivers a signed event to the same handler every CoinPay callback goes through. */
async function deliver(db: Db, body: string, at: Date = AT) {
  return handleCoinPayWebhook(db, recordingClient(), {
    rawBody: body,
    signature: await sign(body),
    at,
  });
}

async function open(db: Db, coinpay: CoinPayClient, planId: string, at: Date = AT) {
  return startPlanPurchase(db, coinpay, {
    organizationId: SEED.organizationId,
    workspaceId: SEED.workspaceId,
    userId: SEED.userId,
    planId,
    appUrl: APP_URL,
    at,
  });
}

async function account(db: Db) {
  return queryOne<{ plan: string; status: string; period_ends_at: string | null }>(
    db,
    'SELECT plan, status, period_ends_at FROM billing_accounts WHERE organization_id = ?',
    [SEED.organizationId],
  );
}

async function purchaseRow(db: Db, id: string) {
  return queryOne<{
    plan_id: string;
    amount_usd: number;
    term_days: number;
    payment_id: string;
    status: string;
    paid_until: string | null;
    review_reason: string | null;
    organization_id: string;
    workspace_id: string;
  }>(db, 'SELECT * FROM plan_purchases WHERE id = ?', [id]);
}

/** A plan put on the account by hand, the only way there was before this. */
async function setByHand(db: Db, plan: string, status = 'active'): Promise<void> {
  await db.execute({
    sql: `INSERT INTO billing_accounts (id, organization_id, plan, status, created_at, updated_at)
          VALUES ('bil_by_hand', ?, ?, ?, ?, ?)`,
    args: [SEED.organizationId, plan, status, now(), now()],
  });
}

describe('readWebhookEvent amount', () => {
  const amountOf = (data: Record<string, unknown>) =>
    readWebhookEvent({ type: 'payment.confirmed', data: { payment_id: 'p', ...data } }).amountUsd;

  test('reads a stated dollar amount, and treats zero or nothing as not stated', () => {
    expect(amountOf({ amount_usd: '29' })).toBe(29);
    expect(amountOf({ amount_usd: 29, amount: 29 })).toBe(29);
    expect(amountOf({ amount: '28.5' })).toBe(28.5);
    // What CoinPay really sends for a crypto payment that arrived in full.
    expect(amountOf({})).toBeUndefined();
    expect(amountOf({ amount_usd: '0', amount: '0' })).toBeUndefined();
    expect(amountOf({ amount_usd: '', amount: null })).toBeUndefined();
    expect(amountOf({ amount_usd: 'lots' })).toBeUndefined();
    expect(amountOf({ amount_usd: true })).toBeUndefined();
  });
});

describe('startPlanPurchase', () => {
  test('opens a session for exactly the plan price, carrying the plan and the workspace', async () => {
    seeded = await seedDatabase('plan-start');
    const { db } = seeded;
    const bodies: SessionBody[] = [];
    const coinpay = recordingClient(bodies);

    expect(purchasablePlans().length).toBeGreaterThan(0);

    for (const plan of purchasablePlans()) {
      const result = await open(db, coinpay, plan.id);
      const body = bodies.at(-1) ?? {};

      expect(body.amount).toBe(PLANS[plan.id].priceUsd);
      expect(body.currency).toBe('USD');
      expect(body.account_id).toBe(SEED.userId);
      expect(body.customer_email).toBe('test@example.com');
      expect(body.property).toBe('outreachgraph.com');
      expect(body.description).toBe(`OutreachGraph: ${plan.name} plan, ${PLAN_TERM_DAYS} days`);
      expect(body.metadata).toMatchObject({
        kind: 'plan',
        purchase_id: result.purchaseId,
        plan_id: plan.id,
        workspace_id: SEED.workspaceId,
        organization_id: SEED.organizationId,
        user_id: SEED.userId,
        term_days: String(PLAN_TERM_DAYS),
      });
      expect(body.success_url).toBe(`${APP_URL}/billing?planPurchase=${result.purchaseId}#plan`);
      expect(body.cancel_url).toBe(`${APP_URL}/billing?plan=${plan.id}#plan`);
      expect(result.paymentUrl).toBe(`https://coinpayportal.com/checkout/${result.sessionId}`);

      const row = await purchaseRow(db, result.purchaseId);
      expect(row).toMatchObject({
        plan_id: plan.id,
        payment_id: result.sessionId,
        status: 'pending',
        paid_until: null,
        organization_id: SEED.organizationId,
        workspace_id: SEED.workspaceId,
      });
      expect(Number(row?.amount_usd)).toBe(plan.priceUsd);
      expect(Number(row?.term_days)).toBe(PLAN_TERM_DAYS);
    }

    // Opening a checkout grants nothing.
    expect((await planFor(db, SEED.workspaceId, AT)).id).toBe('free');
    expect(await account(db)).toBeUndefined();
  });

  test('refuses a plan that is not for sale, before any session is opened', async () => {
    seeded = await seedDatabase('plan-notforsale');
    const { db } = seeded;
    const bodies: SessionBody[] = [];
    const coinpay = recordingClient(bodies);

    for (const planId of ['team', 'free', 'admin', 'enterprise', 'constructor', '']) {
      const refusal = await open(db, coinpay, planId).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ApiError);
      expect((refusal as ApiError).status).toBe(400);
    }

    expect(bodies).toHaveLength(0);
    expect(await queryAll(db, 'SELECT id FROM plan_purchases')).toHaveLength(0);
  });

  test('refuses an account whose plan is not this code to change', async () => {
    seeded = await seedDatabase('plan-byhand-start');
    const { db } = seeded;
    const bodies: SessionBody[] = [];
    await setByHand(db, 'pro');

    const refusal = await open(db, recordingClient(bodies), 'solo').catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(ApiError);
    expect((refusal as ApiError).status).toBe(409);
    expect((refusal as ApiError).message).toBe(PLAN_REFUSALS.plan_set_by_hand);

    await db.execute(`UPDATE billing_accounts SET plan = 'free', status = 'suspended'`);
    const inactive = await open(db, recordingClient(bodies), 'solo').catch((e: unknown) => e);
    expect((inactive as ApiError).message).toBe(PLAN_REFUSALS.account_not_active);

    expect(bodies).toHaveLength(0);
  });
});

describe('plan payment webhook', () => {
  test('grants the plan for thirty days, and only on a signed and paid event', async () => {
    seeded = await seedDatabase('plan-grant');
    const { db } = seeded;
    const purchase = await open(db, recordingClient(), 'solo');
    const confirmed = sessionEvent(purchase.sessionId, 'confirmed');

    // Unsigned, and signed with the wrong secret: refused, nothing granted.
    await expect(
      handleCoinPayWebhook(db, recordingClient(), { rawBody: confirmed, signature: null, at: AT }),
    ).rejects.toThrow('Missing webhook signature');
    await expect(
      handleCoinPayWebhook(db, recordingClient(), {
        rawBody: confirmed,
        signature: await sign(confirmed, 'whsec_somebody_else'),
        at: AT,
      }),
    ).rejects.toThrow('Bad webhook signature');
    expect((await planFor(db, SEED.workspaceId, AT)).id).toBe('free');
    expect((await purchaseRow(db, purchase.purchaseId))?.status).toBe('pending');

    // Seen on chain but not confirmed: recorded, nothing granted.
    const detected = await deliver(db, sessionEvent(purchase.sessionId, 'detected'));
    expect(detected).toMatchObject({ handled: true, credited: false });
    expect((await purchaseRow(db, purchase.purchaseId))?.status).toBe('detected');
    expect((await planFor(db, SEED.workspaceId, AT)).id).toBe('free');
    expect(await account(db)).toBeUndefined();

    // Signed and paid. CoinPay's crypto confirmation states no dollar amount.
    const result = await deliver(db, confirmed);
    const paidUntil = iso(AT.getTime() + TERM);
    expect(result).toEqual({
      handled: true,
      credited: false,
      detail: `Solo plan paid until ${paidUntil} for ${SEED.organizationId}`,
    });

    // The row's organization and plan, not the ones the event's metadata named.
    expect(await account(db)).toEqual({
      plan: 'solo',
      status: 'active',
      period_ends_at: paidUntil,
    });
    expect(await purchaseRow(db, purchase.purchaseId)).toMatchObject({
      status: 'confirmed',
      paid_until: paidUntil,
    });
    expect((await planFor(db, SEED.workspaceId, AT)).id).toBe('solo');

    // A plan is not credits.
    expect((await creditsFor(db, SEED.organizationId)).granted).toBe(0);
  });

  test('a payment delivered again, or forwarded after it confirmed, is applied once', async () => {
    seeded = await seedDatabase('plan-replay');
    const { db } = seeded;
    const purchase = await open(db, recordingClient(), 'solo');
    const confirmed = sessionEvent(purchase.sessionId, 'confirmed');

    await deliver(db, confirmed);
    const first = await account(db);
    expect(first?.period_ends_at).toBe(iso(AT.getTime() + TERM));

    // The same event again, days later, and CoinPay's `forwarded` for the
    // same payment, which carries `amount_usd: '0'`.
    const replay = await deliver(db, confirmed, later(3));
    const forwarded = await deliver(
      db,
      sessionEvent(purchase.sessionId, 'forwarded', { amount_usd: '0', amount: '0' }),
      later(4),
    );
    const lateDetected = await deliver(db, sessionEvent(purchase.sessionId, 'detected'), later(5));

    expect(replay).toEqual({
      handled: true,
      credited: false,
      detail: 'plan payment already applied',
    });
    expect(forwarded.detail).toBe('plan payment already applied');
    expect(lateDetected).toMatchObject({ handled: true, credited: false });
    expect(await account(db)).toEqual(first);
    expect((await purchaseRow(db, purchase.purchaseId))?.status).toBe('confirmed');
  });

  test('grants on a forwarded event that states $0, as CoinPay sends it', async () => {
    // CoinPay's `payment.forwarded` can carry `amount_usd: '0'` for a payment
    // that arrived in full, and it is sometimes the first event to name the
    // checkout session. Zero is "not stated", never "paid nothing".
    seeded = await seedDatabase('plan-forwarded-first');
    const { db } = seeded;
    const purchase = await open(db, recordingClient(), 'pro');

    const result = await deliver(
      db,
      sessionEvent(purchase.sessionId, 'forwarded', { amount_usd: '0', amount: '0' }),
    );

    expect(result.detail).toBe(
      `Pro plan paid until ${iso(AT.getTime() + TERM)} for ${SEED.organizationId}`,
    );
    expect((await planFor(db, SEED.workspaceId, AT)).id).toBe('pro');
  });

  test('never grants when the amount is below the plan price', async () => {
    seeded = await seedDatabase('plan-underpaid');
    const { db } = seeded;
    const coinpay = recordingClient();

    // The event itself states less than the price.
    const short = await open(db, coinpay, 'pro');
    const stated = pro.priceUsd - 1;
    const result = await deliver(
      db,
      sessionEvent(short.sessionId, 'confirmed', { amount_usd: String(stated), amount: stated }),
    );
    expect(result).toEqual({
      handled: true,
      credited: false,
      detail: `plan payment held for review: paid $${stated}, the Pro plan costs $${pro.priceUsd}`,
    });
    expect((await purchaseRow(db, short.purchaseId))?.status).toBe('needs_review');
    expect(await account(db)).toBeUndefined();

    // Held stays held: a later event that states no amount does not grant it.
    const again = await deliver(db, sessionEvent(short.sessionId, 'forwarded'));
    expect(again.detail).toStartWith('plan payment held for review');
    expect(await account(db)).toBeUndefined();

    // The session was opened for less than the plan costs now.
    const cheap = await open(db, coinpay, 'solo');
    await db.execute({
      sql: 'UPDATE plan_purchases SET amount_usd = ? WHERE id = ?',
      args: [solo.priceUsd - 0.01, cheap.purchaseId],
    });
    const charged = await deliver(db, sessionEvent(cheap.sessionId, 'confirmed', {}, 'pay_cheap'));
    expect(charged.detail).toStartWith('plan payment held for review: charged $');
    expect((await purchaseRow(db, cheap.purchaseId))?.status).toBe('needs_review');

    expect(await account(db)).toBeUndefined();
    expect((await planFor(db, SEED.workspaceId, AT)).id).toBe('free');

    // Exactly the price is not an underpayment.
    const exact = await open(db, coinpay, 'solo');
    await deliver(
      db,
      sessionEvent(exact.sessionId, 'confirmed', { amount_usd: String(solo.priceUsd) }, 'pay_ok'),
    );
    expect((await account(db))?.plan).toBe('solo');
  });

  test('never grants a plan id that is not for sale', async () => {
    seeded = await seedDatabase('plan-unknown');
    const { db } = seeded;
    const coinpay = recordingClient();

    for (const planId of ['enterprise', 'team', 'free', 'admin']) {
      const purchase = await open(db, coinpay, 'pro');
      await db.execute({
        sql: 'UPDATE plan_purchases SET plan_id = ? WHERE id = ?',
        args: [planId, purchase.purchaseId],
      });

      const result = await deliver(
        db,
        sessionEvent(purchase.sessionId, 'confirmed', {}, `pay_${planId}`),
      );

      expect(result).toEqual({
        handled: true,
        credited: false,
        detail: `plan payment held for review: plan ${planId} is not for sale`,
      });
      expect(await purchaseRow(db, purchase.purchaseId)).toMatchObject({
        status: 'needs_review',
        paid_until: null,
      });
    }

    expect(await account(db)).toBeUndefined();
    expect((await planFor(db, SEED.workspaceId, AT)).id).toBe('free');
  });

  test('a second payment extends a running term from its end, not from now', async () => {
    seeded = await seedDatabase('plan-extend');
    const { db } = seeded;
    const coinpay = recordingClient();

    const first = await open(db, coinpay, 'solo');
    await deliver(db, sessionEvent(first.sessionId, 'confirmed', {}, 'pay_1'));

    const second = await open(db, coinpay, 'solo', later(10));
    await deliver(db, sessionEvent(second.sessionId, 'confirmed', {}, 'pay_2'), later(10));

    expect(await account(db)).toEqual({
      plan: 'solo',
      status: 'active',
      period_ends_at: iso(AT.getTime() + 2 * TERM),
    });
    expect((await purchaseRow(db, second.purchaseId))?.paid_until).toBe(
      iso(AT.getTime() + 2 * TERM),
    );
    // The first payment's own record is not rewritten.
    expect((await purchaseRow(db, first.purchaseId))?.paid_until).toBe(iso(AT.getTime() + TERM));
  });

  test('buying Pro on Solo sets Pro, with the unused Solo time carried at its value', async () => {
    seeded = await seedDatabase('plan-switch');
    const { db } = seeded;
    const coinpay = recordingClient();

    const first = await open(db, coinpay, 'solo');
    await deliver(db, sessionEvent(first.sessionId, 'confirmed', {}, 'pay_solo'));
    expect((await planFor(db, SEED.workspaceId, later(10))).id).toBe('solo');

    const upgrade = await open(db, coinpay, 'pro', later(10));
    await deliver(db, sessionEvent(upgrade.sessionId, 'confirmed', {}, 'pay_pro'), later(10));

    // Twenty Solo days were unused. They are worth 20 x 29 / 79 Pro days.
    const carried = Math.floor((20 * DAY * solo.priceUsd) / pro.priceUsd);
    const paidUntil = iso(later(10).getTime() + TERM + carried);

    expect(await account(db)).toEqual({ plan: 'pro', status: 'active', period_ends_at: paidUntil });
    expect((await planFor(db, SEED.workspaceId, later(10))).id).toBe('pro');
    expect(Date.parse(paidUntil)).toBeLessThan(AT.getTime() + 2 * TERM);
  });

  test('the term ends by itself: the account is back on Free', async () => {
    seeded = await seedDatabase('plan-expiry');
    const { db } = seeded;
    const coinpay = recordingClient();
    const purchase = await open(db, coinpay, 'pro');
    await deliver(db, sessionEvent(purchase.sessionId, 'confirmed'));

    const lastMoment = new Date(AT.getTime() + TERM - 1);
    const end = new Date(AT.getTime() + TERM);

    expect((await planFor(db, SEED.workspaceId, lastMoment)).id).toBe('pro');
    expect((await planFor(db, SEED.workspaceId, end)).id).toBe('free');
    expect((await planFor(db, SEED.workspaceId, later(400))).id).toBe('free');

    const during = await planBillingOverview(db, { ...OWNER, at: lastMoment });
    const after = await planBillingOverview(db, { ...OWNER, at: end });
    expect(during.paidUntil).toBe(end.toISOString());
    expect(after.paidUntil).toBeNull();
    // Nothing renewed it, and nothing was charged again.
    expect(await queryAll(db, 'SELECT id FROM plan_purchases')).toHaveLength(1);

    // Paying again after the end starts a fresh term from that moment.
    const again = await open(db, coinpay, 'pro', later(45));
    await deliver(db, sessionEvent(again.sessionId, 'confirmed', {}, 'pay_again'), later(45));
    expect((await account(db))?.period_ends_at).toBe(iso(later(45).getTime() + TERM));
    expect((await planFor(db, SEED.workspaceId, later(45))).id).toBe('pro');
  });

  test('a payment never overwrites a plan that was set by hand', async () => {
    seeded = await seedDatabase('plan-byhand-webhook');
    const { db } = seeded;

    // Opened while on Free, then somebody set Team by hand before it was paid.
    const purchase = await open(db, recordingClient(), 'solo');
    await setByHand(db, 'team');

    const result = await deliver(db, sessionEvent(purchase.sessionId, 'confirmed'));

    expect(result.detail).toBe('plan payment held for review: plan_set_by_hand');
    expect(await account(db)).toEqual({ plan: 'team', status: 'active', period_ends_at: null });
    expect((await purchaseRow(db, purchase.purchaseId))?.status).toBe('needs_review');
  });
});

describe('plan checkout over HTTP', () => {
  function harness(db: Db, bodies: SessionBody[], actor: RequestActor = OWNER): Hono<AppEnv> {
    return createApp({
      db,
      secureCookies: false,
      appUrl: APP_URL,
      authenticate: async () => actor,
      coinpay: recordingClient(bodies),
    });
  }

  const checkout = (app: Hono<AppEnv>, body: Record<string, unknown>) =>
    app.request('/api/v1/billing/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  type Billing = {
    plan: { id: string; name: string; paidUntil: string | null };
    planOffers: {
      id: string;
      name: string;
      priceUsd: number;
      termDays: number;
      prospectsPerMonth: number;
      gridCellsPerMonth: number;
      change: string;
      paidUntilAfter: string | null;
      closedReason: string;
    }[];
    planPurchases: { id: string; plan_id: string; status: string; paid_until: string | null }[];
    canBuyPlan: boolean;
    packs: unknown[];
  };

  test('the checkout route sells a plan to an owner, through the same callback', async () => {
    seeded = await seedDatabase('plan-http');
    const { db } = seeded;
    const bodies: SessionBody[] = [];
    const app = harness(db, bodies);

    // The billing view offers exactly the plans for sale, priced from the table.
    const before = (await (await app.request('/api/v1/billing')).json()) as Billing;
    expect(before.plan).toMatchObject({ id: 'free', paidUntil: null });
    expect(before.canBuyPlan).toBe(true);
    expect(before.planOffers.map((offer) => offer.id)).toEqual(
      purchasablePlans().map((plan) => plan.id),
    );
    for (const offer of before.planOffers) {
      const plan = PLANS[offer.id as 'solo' | 'pro'];
      expect(offer).toMatchObject({
        name: plan.name,
        priceUsd: plan.priceUsd,
        termDays: PLAN_TERM_DAYS,
        prospectsPerMonth: plan.prospectsPerMonth,
        gridCellsPerMonth: plan.gridCellsPerMonth,
        change: 'new',
        closedReason: '',
      });
    }
    // The credit packs are still there, untouched.
    expect(before.packs.length).toBeGreaterThan(0);

    // Neither product, or both, is refused before anything is opened.
    expect((await checkout(app, {})).status).toBe(400);
    expect((await checkout(app, { planId: 'solo', packId: 'pack_100' })).status).toBe(400);
    expect((await checkout(app, { planId: 'team' })).status).toBe(400);
    expect(bodies).toHaveLength(0);

    const response = await checkout(app, { planId: 'solo' });
    expect(response.status).toBe(201);
    const opened = (await response.json()) as {
      purchaseId: string;
      paymentUrl: string;
      plan: { id: string; name: string; priceUsd: number };
      termDays: number;
    };
    expect(opened.plan).toEqual({ id: 'solo', name: solo.name, priceUsd: solo.priceUsd });
    expect(opened.termDays).toBe(PLAN_TERM_DAYS);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.amount).toBe(solo.priceUsd);
    expect(opened.paymentUrl).toBe('https://coinpayportal.com/checkout/cs_plan_1');

    // Still Free until CoinPay says so, on the one callback route there is.
    const pending = (await (await app.request('/api/v1/billing')).json()) as Billing;
    expect(pending.plan.id).toBe('free');
    expect(pending.planPurchases).toMatchObject([{ id: opened.purchaseId, status: 'pending' }]);

    const event = sessionEvent('cs_plan_1', 'confirmed');
    const callback = await app.request('/api/v1/coinpay/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': await sign(event) },
      body: event,
    });
    expect(callback.status).toBe(200);

    const after = (await (await app.request('/api/v1/billing')).json()) as Billing;
    expect(after.plan.id).toBe('solo');
    expect(after.plan.paidUntil).not.toBeNull();
    const term = Date.parse(after.plan.paidUntil ?? '') - Date.now();
    expect(term).toBeGreaterThan(TERM - 60_000);
    expect(term).toBeLessThanOrEqual(TERM);
    expect(after.planPurchases).toMatchObject([
      { id: opened.purchaseId, plan_id: 'solo', status: 'confirmed' },
    ]);
    // What paying again would do now: extend Solo, or switch to Pro.
    expect(after.planOffers.map((offer) => offer.change)).toEqual(['extend', 'switch']);

    // An unsigned callback for the same session changes nothing and is refused.
    const unsigned = await app.request('/api/v1/coinpay/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: event,
    });
    expect(unsigned.status).toBe(401);
  });

  test('a member cannot buy a plan', async () => {
    seeded = await seedDatabase('plan-http-member');
    const { db } = seeded;
    const bodies: SessionBody[] = [];
    const app = harness(db, bodies, { ...OWNER, role: 'member' });

    expect((await checkout(app, { planId: 'solo' })).status).toBe(403);
    expect(bodies).toHaveLength(0);
    expect(await queryAll(db, 'SELECT id FROM plan_purchases')).toHaveLength(0);

    const billing = (await (await app.request('/api/v1/billing')).json()) as Billing;
    expect(billing.canBuyPlan).toBe(false);
  });
});
