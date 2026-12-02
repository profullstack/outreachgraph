/**
 * The keyless buyer routes: a preview is cached per site and throttled per
 * address, bad input is a 400, and the pixel always answers 204.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { Hono } from 'hono';
import type { BuyerPreview } from '@outreachgraph/pipeline';
import { ApiError } from './context';
import { publicBuyerRoutes } from './public-buyers';
import { FixedWindowLimiter } from './public-directory';
import { seedDatabase, type SeededDatabase } from './test-seed';

setDefaultTimeout(30_000);

let seeded: SeededDatabase | undefined;
afterEach(() => {
  seeded?.cleanup();
  seeded = undefined;
});

const PREVIEW: BuyerPreview = {
  site: { url: 'https://acme.dev/', name: 'Acme' },
  keywords: ['siem'],
  subreddits: [],
  read: 3,
  conversations: [],
  judged: true,
  generatedAt: '2026-12-02T00:00:00.000Z',
};

async function routes(label: string, perAddress = 5, gate?: Promise<void>) {
  seeded = await seedDatabase(label);
  let runs = 0;
  const inner = publicBuyerRoutes({
    db: seeded.db,
    origin: () => 'https://outreachgraph.com',
    preview: async () => {
      runs += 1;
      if (gate) await gate;
      return PREVIEW;
    },
    perAddressLimiter: new FixedWindowLimiter(perAddress, 3_600_000),
  });
  // The app's error shape, as in app.ts.
  const router = new Hono();
  router.route('/', inner);
  router.onError((error, c) => {
    if (!(error instanceof ApiError)) throw error;
    const retry = (error.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds;
    if (retry) c.header('retry-after', String(retry));
    return c.json({ error: { code: error.code } }, error.status as 400);
  });
  const post = (url: unknown) =>
    router.request('/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.9' },
      body: JSON.stringify({ url }),
    });
  return { router, post, runs: () => runs };
}

describe('public buyer routes', () => {
  test('a slow preview is a job the client polls', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { router } = await routes('pb-async', 5, gate);
    const started = await router.request('/preview?wait=0', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'slow.dev' }),
    });
    expect(started.status).toBe(202);
    const { id } = (await started.json()) as { id: string };
    expect(id).toBe('slow.dev');
    expect((await router.request(`/preview/${id}`)).status).toBe(202);
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const done = await router.request(`/preview/${id}`);
    expect(done.status).toBe(200);
    expect(((await done.json()) as { preview: unknown }).preview).toEqual(PREVIEW);
    expect((await router.request('/preview/never.dev')).status).toBe(404);
  });

  test('a preview is computed once per site, whatever the spelling', async () => {
    const { post, runs } = await routes('pb-cache');
    const first = await post('acme.dev');
    expect(first.status).toBe(200);
    expect(((await first.json()) as { cached: boolean }).cached).toBe(false);
    const second = await post('https://www.acme.dev/pricing');
    expect(((await second.json()) as { cached: boolean }).cached).toBe(true);
    expect(runs()).toBe(1);
  });

  test('bad input is a 400 and the throttle answers 429', async () => {
    const { post } = await routes('pb-limit', 1);
    expect((await post('not a site')).status).toBe(400);
    expect((await post(42)).status).toBe(400);
    expect((await post('one.dev')).status).toBe(200);
    const limited = await post('two.dev');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
  });

  test('the pixel script and events never fail on a customer site', async () => {
    const { router } = await routes('pb-pixel');
    const script = await router.request('/px.js');
    expect(script.headers.get('content-type')).toContain('javascript');
    expect(await script.text()).toContain('https://outreachgraph.com/api/v1/public/buyers/px');
    const event = await router.request('/px', {
      method: 'POST',
      body: '{"ref":"og.cld_nosuchlead123","event":"visit","visitor":"v"}',
    });
    expect(event.status).toBe(204);
    expect(event.headers.get('access-control-allow-origin')).toBe('*');
    expect((await router.request('/px', { method: 'POST', body: 'garbage' })).status).toBe(204);
    expect((await router.request('/px?ref=x')).status).toBe(204);
  });

  test('recent conversations are public and cacheable', async () => {
    const { router } = await routes('pb-recent');
    const response = await router.request('/recent');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('public');
    expect(await response.json()).toEqual({ conversations: [] });
  });
});
