import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { seedDatabase, SEED, type SeededDatabase } from './test-seed';
import { createApp } from './app';
import { startSession, SESSION_COOKIE } from './auth';

let seeded: SeededDatabase | undefined;
afterEach(() => {
  seeded?.cleanup();
  seeded = undefined;
});
const origin = 'https://outreachgraph.test';
const clientId = 'outreachgraph-cli';
const base = '/api/v1/cli/device';
const form = (body: Record<string, string>, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(body).toString(),
});
const grantType = 'urn:ietf:params:oauth:grant-type:device_code';

async function harness() {
  seeded = await seedDatabase('cli-device');
  const db = seeded.db;
  const app = createApp({ db, appUrl: origin, secureCookies: false });
  const session = await startSession(db, SEED.userId);
  const cookie = SESSION_COOKIE + '=' + session.token;
  const start = await app.request(
    base + '/start',
    form({ client_id: clientId, scope: 'campaigns:draft' }),
  );
  expect(start.status).toBe(200);
  const grant = (await start.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
  };
  const poll = () =>
    app.request(
      base + '/token',
      form({ client_id: clientId, grant_type: grantType, device_code: grant.device_code }),
    );
  const ready = () =>
    db.execute("UPDATE cli_device_grants SET next_poll_at = '2000-01-01T00:00:00.000Z'");
  const approve = (decision = 'approve', headers = { cookie, origin }) =>
    app.request(base + '/approve', form({ code: grant.user_code, decision }, headers));
  return { app, db, grant, poll, ready, approve, cookie };
}

test('device flow requires same-origin browser approval; tokens are one-use and draft scoped', async () => {
  const { app, db, grant, poll, ready, approve, cookie } = await harness();
  expect(grant.verification_uri).toBe(origin + base + '/approve');
  expect((await app.request(base + '/approve')).status).toBe(302);
  expect((await approve('approve', { cookie: '', origin })).status).toBe(403);
  await ready();
  expect(await (await poll()).json()).toEqual({ error: 'authorization_pending' });
  expect(await (await poll()).json()).toEqual({ error: 'slow_down' });
  expect((await approve('approve', { cookie, origin: 'https://attacker.test' })).status).toBe(403);
  expect((await approve('approve', { cookie, origin: 'null' })).status).toBe(403);
  expect(
    (
      await app.request(
        base + '/approve',
        form({ code: grant.user_code, decision: 'approve' }, { cookie }),
      )
    ).status,
  ).toBe(403);
  const approved = await approve();
  expect(approved.status).toBe(200);
  expect(await approved.text()).toContain('og auth resume');
  expect((await approve()).status).toBe(400);
  await ready();
  const response = await poll();
  expect(response.status).toBe(200);
  const result = (await response.json()) as { access_token: string };
  expect(result.access_token).toMatch(/^og_device_/);
  const bearer = { authorization: 'Bearer ' + result.access_token };
  expect((await app.request('/api/v1/campaigns', { headers: bearer })).status).toBe(200);
  expect((await app.request('/api/v1/api-keys', { headers: bearer })).status).toBe(401);
  expect((await app.request('/api/v1/settings', { headers: bearer })).status).toBe(401);
  const create = (autopilot: boolean) =>
    app.request('/api/v1/campaigns', {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json' },
      body: JSON.stringify({
        input: 'non-tech startup founders',
        offeringId: SEED.offeringId,
        sourceUrl: 'https://example.com',
        autopilot,
      }),
    });
  expect((await create(true)).status).toBe(403);
  expect((await create(false)).status).toBe(202);
  expect(await (await poll()).json()).toEqual({ error: 'invalid_grant' });
  const revoked = await app.request(
    base + '/revoke',
    form({ client_id: clientId, token: result.access_token }),
  );
  expect(revoked.status).toBe(200);
  expect((await app.request('/api/v1/campaigns', { headers: bearer })).status).toBe(401);
  const rows = await db.execute('SELECT device_hash, token_hash FROM cli_device_grants');
  expect(JSON.stringify(rows.rows)).not.toContain(result.access_token);
  expect(JSON.stringify(rows.rows)).not.toContain(grant.device_code);
});

test('denied and expired codes cannot issue a credential', async () => {
  const { db, approve, poll, ready } = await harness();
  expect((await approve('deny')).status).toBe(200);
  expect(await (await poll()).json()).toEqual({ error: 'access_denied' });
  await db.execute("UPDATE cli_device_grants SET expires_at = '2000-01-01T00:00:00.000Z'");
  await ready();
  expect(await (await poll()).json()).toEqual({ error: 'expired_token' });
});

test('browser approval preserves same-origin POST Origin and permits only its pinned stylesheet', async () => {
  const { app, cookie } = await harness();
  const response = await app.request(base + '/approve', { headers: { cookie } });
  expect(response.status).toBe(200);
  expect(response.headers.get('referrer-policy')).toBe('same-origin');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const html = await response.text();
  expect(html).toContain('<meta name="referrer" content="same-origin">');
  expect(html).toContain('<form method="post" action="/api/v1/cli/device/approve">');
  expect(html).toContain('<label for="code">Device code</label>');
  expect(html).toContain('name="decision" value="approve"');
  expect(html).toContain('name="decision" value="deny"');
  const stylesheet = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1];
  expect(stylesheet).toBeDefined();
  const hash = createHash('sha256').update(stylesheet!).digest('base64');
  const csp = response.headers.get('content-security-policy')!;
  expect(csp).toContain("style-src 'sha256-" + hash + "'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain('unsafe-inline');
});
