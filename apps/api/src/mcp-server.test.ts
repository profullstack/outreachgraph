import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { now } from '@outreachgraph/db';
import { HOSTED_TOOLS } from '../../mcp/src/hosted';
import { createApp } from './app';
import {
  mintPasswordResetToken,
  registerUser,
  resetPassword,
  SESSION_COOKIE,
  startSession,
} from './auth';
import { seedDatabase, SEED, type SeededDatabase } from './test-seed';

const ORIGIN = 'https://outreachgraph.test';
const RESOURCE = `${ORIGIN}/mcp`;
const OAUTH = '/api/v1/oauth';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

let seeded: SeededDatabase | undefined;
afterEach(() => {
  seeded?.cleanup();
  seeded = undefined;
});

const form = (body: Record<string, string>, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(body).toString(),
});
const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
}

async function harness() {
  seeded = await seedDatabase('mcp-server');
  const { db } = seeded;
  const app = createApp({ db, appUrl: ORIGIN, secureCookies: false });
  const cookieFor = async (userId: string) =>
    `${SESSION_COOKIE}=${(await startSession(db, userId)).token}`;
  const cookie = await cookieFor(SEED.userId);

  const register = async (redirect: string | string[] = CLAUDE, extra: object = {}) =>
    app.request(
      `${OAUTH}/register`,
      json({ client_name: 'Claude', redirect_uris: [redirect].flat(), ...extra }),
    );
  const clientId = async (redirect = CLAUDE) =>
    ((await (await register(redirect)).json()) as { client_id: string }).client_id;

  const query = (client: string, challenge: string, over: Record<string, string> = {}) => ({
    response_type: 'code',
    client_id: client,
    redirect_uri: CLAUDE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st&ate"1',
    resource: RESOURCE,
    ...over,
  });
  const authorize = (params: Record<string, string>, as = cookie) =>
    app.request(`${OAUTH}/authorize?${new URLSearchParams(params)}`, { headers: { cookie: as } });

  /** Fills in the consent form the way a browser would. */
  const consent = async (
    params: Record<string, string>,
    decision = 'allow',
    as = cookie,
    origin = ORIGIN,
  ) => {
    const page = await (await authorize(params, as)).text();
    return app.request(
      `${OAUTH}/authorize`,
      form({ ...params, csrf: hidden(page, 'csrf'), decision }, { cookie: as, origin }),
    );
  };
  const connect = async (over: Record<string, string> = {}, as = cookie) => {
    const client = await clientId(over.redirect_uri ?? CLAUDE);
    const { verifier, challenge } = pkce();
    const back = landing(await (await consent(query(client, challenge, over), 'allow', as)).text());
    const exchange = (more: Record<string, string> = {}) =>
      app.request(
        `${OAUTH}/token`,
        form({
          grant_type: 'authorization_code',
          client_id: client,
          code: back.searchParams.get('code') ?? '',
          redirect_uri: over.redirect_uri ?? CLAUDE,
          code_verifier: verifier,
          resource: RESOURCE,
          ...more,
        }),
      );
    return { client, back, exchange };
  };
  const tokens = async (over: Record<string, string> = {}, as = cookie) => {
    const { client, exchange } = await connect(over, as);
    const response = await exchange();
    expect(response.status).toBe(200);
    return { client, ...((await response.json()) as Tokens) };
  };
  const refresh = (client: string, token: string, more: Record<string, string> = {}) =>
    app.request(
      `${OAUTH}/token`,
      form({ grant_type: 'refresh_token', client_id: client, refresh_token: token, ...more }),
    );
  const rpc = (token: string, method: string, params: object = {}) =>
    app.request(
      '/mcp',
      json(
        { jsonrpc: '2.0', id: 1, method, params },
        { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
      ),
    );
  const call = async (token: string, name: string, args: object = {}) => {
    const response = await rpc(token, 'tools/call', { name, arguments: args });
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    return { failed: result.isError === true, text: result.content[0]?.text ?? '' };
  };
  return {
    app,
    db,
    cookie,
    cookieFor,
    register,
    clientId,
    query,
    authorize,
    consent,
    connect,
    tokens,
    refresh,
    rpc,
    call,
  };
}

const unescape = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
const hidden = (page: string, name: string) =>
  unescape(new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? '');
const landing = (page: string) =>
  new URL(unescape(/http-equiv="refresh" content="0;url=([^"]*)"/.exec(page)?.[1] ?? ''));

describe('metadata', () => {
  test('describes the resource and the authorization server', async () => {
    const { app } = await harness();
    for (const path of ['', '/mcp']) {
      const body = await (await app.request(`/.well-known/oauth-protected-resource${path}`)).json();
      expect(body).toMatchObject({ resource: RESOURCE, authorization_servers: [ORIGIN] });
    }
    const server = await (await app.request('/.well-known/oauth-authorization-server')).json();
    expect(server).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}${OAUTH}/authorize`,
      token_endpoint: `${ORIGIN}${OAUTH}/token`,
      registration_endpoint: `${ORIGIN}${OAUTH}/register`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe('registration', () => {
  test('takes the chat apps and loopback, as public clients', async () => {
    const { register } = await harness();
    for (const uri of [
      CLAUDE,
      'https://claude.com/api/mcp/auth_callback',
      'https://chatgpt.com/connector_platform_oauth_redirect',
      'https://chatgpt.com/connector/oauth/AbC_12-3',
      'http://localhost:49152/callback',
      'http://127.0.0.1/cb',
      'http://[::1]:8080/cb',
    ]) {
      const response = await register(uri, { token_endpoint_auth_method: 'client_secret_basic' });
      expect(response.status).toBe(201);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.token_endpoint_auth_method).toBe('none');
      expect(body.client_secret).toBeUndefined();
    }
  });

  test('refuses every other redirect', async () => {
    const { register } = await harness();
    for (const uri of [
      'https://evil.example/cb',
      'https://claude.ai/api/mcp/auth_callback/../evil',
      'https://claude.ai/api/mcp/auth_callback?x=1',
      'https://claude.ai.evil.example/api/mcp/auth_callback',
      'https://chatgpt.com/connector/oauth/',
      'https://chatgpt.com/connector/oauth/a/b',
      'https://chatgpt.com/connector/oauth/a?next=https://evil.example',
      'http://claude.ai/api/mcp/auth_callback',
      'https://localhost:3000/cb',
      'http://localhost@evil.example/cb',
      'http://localhost.evil.example/cb',
      'http://localhost:99999/cb',
      'http://localhost:3000/cb#x',
      'myapp://callback',
      'javascript:alert(1)',
    ]) {
      const response = await register(uri);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
    }
    // One good address does not carry a bad one in.
    expect((await register([CLAUDE, 'https://evil.example/cb'])).status).toBe(400);
  });
});

describe('authorize', () => {
  test('sends a signed-out visitor to the login page and back', async () => {
    const { app, clientId, query } = await harness();
    const params = new URLSearchParams(query(await clientId(), pkce().challenge));
    const response = await app.request(`${OAUTH}/authorize?${params}`);
    expect(response.status).toBe(302);
    const to = new URL(response.headers.get('location') ?? '', ORIGIN);
    expect(to.pathname).toBe('/login');
    expect(to.searchParams.get('next')).toBe(`${OAUTH}/authorize?${params}`);
  });

  test('names the app, the host it returns to and the workspace, unframed', async () => {
    const { app, db, authorize, query, clientId } = await harness();
    const id = await clientId();
    await db.execute({
      sql: 'UPDATE mcp_oauth_clients SET name = ? WHERE id = ?',
      args: ['<script>x</script>', id],
    });
    const response = await authorize(query(id, pkce().challenge));
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(page).not.toContain('<script');
    expect(page).toContain('<strong>claude.ai</strong>');
    expect(page).toContain('test@example.com');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(app).toBeDefined();
  });

  test('never redirects to an address the client did not register', async () => {
    const { authorize, query, clientId } = await harness();
    const id = await clientId();
    for (const redirect_uri of [
      'https://evil.example/cb',
      'https://claude.com/api/mcp/auth_callback',
      '',
    ]) {
      const response = await authorize(query(id, pkce().challenge, { redirect_uri }));
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
    }
    expect((await authorize(query('mcc_nope', pkce().challenge))).status).toBe(400);
  });

  test('a loopback port may differ from the registered one, the path may not', async () => {
    const { authorize, query, clientId } = await harness();
    const id = await clientId('http://127.0.0.1:1000/cb');
    const at = async (redirect_uri: string) =>
      (await authorize(query(id, pkce().challenge, { redirect_uri }))).status;
    expect(await at('http://127.0.0.1:2000/cb')).toBe(200);
    expect(await at('http://127.0.0.1:2000/other')).toBe(400);
    expect(await at('http://localhost:2000/cb')).toBe(400);
  });

  test('tells the client about other mistakes, with iss and state', async () => {
    const { authorize, query, clientId } = await harness();
    const id = await clientId();
    const { challenge } = pkce();
    for (const [over, error] of [
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: '' }, 'invalid_request'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
      [{ scope: 'admin' }, 'invalid_scope'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
    ] as const) {
      const response = await authorize(query(id, challenge, over));
      expect(response.status).toBe(302);
      const to = new URL(response.headers.get('location') ?? '');
      expect(to.origin + to.pathname).toBe(CLAUDE);
      expect(to.searchParams.get('error')).toBe(error);
      expect(to.searchParams.get('iss')).toBe(ORIGIN);
      expect(to.searchParams.get('state')).toBe('st&ate"1');
    }
  });

  test('approval needs our own page, this session and the same request', async () => {
    const { app, db, authorize, consent, query, clientId, cookie, cookieFor } = await harness();
    const params = query(await clientId(), pkce().challenge);
    const grants = async () =>
      Number((await db.execute('SELECT COUNT(*) AS n FROM mcp_oauth_grants')).rows[0]?.n);

    expect((await consent(params, 'allow', cookie, 'https://evil.example')).status).toBe(403);
    expect((await consent(params, 'allow', cookie, 'null')).status).toBe(403);

    const post = (body: Record<string, string>, as = cookie) =>
      app.request(
        `${OAUTH}/authorize`,
        form({ ...body, decision: 'allow' }, { cookie: as, origin: ORIGIN }),
      );
    const csrf = hidden(await (await authorize(params)).text(), 'csrf');
    expect((await post(params)).status).toBe(403);
    expect((await post({ ...params, csrf, state: 'other' })).status).toBe(403);
    expect((await post({ ...params, csrf }, await cookieFor(SEED.userId))).status).toBe(403);
    expect((await post({ ...params, csrf }, '')).status).toBe(403);
    expect(await grants()).toBe(0);

    expect((await post({ ...params, csrf })).status).toBe(200);
    expect(await grants()).toBe(1);
  });

  test('cancel returns access_denied and connects nothing', async () => {
    const { consent, query, clientId } = await harness();
    const page = await consent(query(await clientId(), pkce().challenge), 'deny');
    const to = landing(await page.text());
    expect(to.searchParams.get('error')).toBe('access_denied');
    expect(to.searchParams.get('iss')).toBe(ORIGIN);
    expect(to.searchParams.get('code')).toBeNull();
  });

  test('an unverified account cannot connect', async () => {
    const { db, authorize, query, clientId } = await harness();
    await db.execute('UPDATE users SET email_verified_at = NULL');
    expect((await authorize(query(await clientId(), pkce().challenge))).status).toBe(403);
  });
});

describe('tokens', () => {
  test('a code is exchanged once, by its verifier; reuse ends the connection', async () => {
    const { connect, rpc } = await harness();
    const { back, exchange } = await connect();
    expect(back.origin + back.pathname).toBe(CLAUDE);
    expect(back.searchParams.get('iss')).toBe(ORIGIN);
    expect(back.searchParams.get('state')).toBe('st&ate"1');

    const wrongs: Record<string, string>[] = [
      { code_verifier: pkce().verifier },
      { redirect_uri: 'https://claude.com/api/mcp/auth_callback' },
      { resource: 'https://other.example/mcp' },
      { client_id: 'mcc_other' },
    ];
    for (const wrong of wrongs) {
      expect((await exchange(wrong)).status).toBeGreaterThanOrEqual(400);
    }
    const first = await exchange();
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const { access_token } = (await first.json()) as Tokens;
    expect((await rpc(access_token, 'tools/list')).status).toBe(200);

    expect(await (await exchange()).json()).toMatchObject({ error: 'invalid_grant' });
    expect((await rpc(access_token, 'tools/list')).status).toBe(401);
  });

  test('one client cannot use a code or a refresh token of another', async () => {
    const { connect, tokens, refresh, clientId } = await harness();
    const other = await clientId();
    const { exchange } = await connect();
    expect((await exchange({ client_id: other })).status).toBe(400);
    const mine = await tokens();
    expect((await refresh(other, mine.refresh_token)).status).toBe(400);
    expect((await refresh(mine.client, mine.refresh_token)).status).toBe(200);
  });

  test('refresh tokens rotate, and an old one ends the connection', async () => {
    const { tokens, refresh, rpc } = await harness();
    const first = await tokens();
    const second = (await (await refresh(first.client, first.refresh_token)).json()) as Tokens;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await rpc(second.access_token, 'tools/list')).status).toBe(200);

    expect((await refresh(first.client, first.refresh_token)).status).toBe(400);
    expect((await rpc(second.access_token, 'tools/list')).status).toBe(401);
    expect((await refresh(first.client, second.refresh_token)).status).toBe(400);
  });

  test('two exchanges of one code at once yield at most one pair', async () => {
    const { connect } = await harness();
    const { exchange } = await connect();
    const results = await Promise.all([exchange(), exchange()]);
    expect(results.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
  });

  test('a refresh cannot widen the scope', async () => {
    const { tokens, refresh } = await harness();
    const mine = await tokens({ scope: 'outreach:read' });
    const response = await refresh(mine.client, mine.refresh_token, { scope: 'outreach:write' });
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
  });

  test('nothing presented is stored readable', async () => {
    const { db, tokens } = await harness();
    const mine = await tokens();
    const rows = JSON.stringify((await db.execute('SELECT * FROM mcp_oauth_tokens')).rows);
    expect(rows).not.toContain(mine.access_token);
    expect(rows).not.toContain(mine.refresh_token);
  });
});

describe('/mcp', () => {
  test('a 401 points at the metadata', async () => {
    const { app, rpc } = await harness();
    for (const response of [
      await app.request('/mcp', json({})),
      await app.request('/mcp'),
      await rpc('og_mcp_nope', 'tools/list'),
      await rpc('og_live_nope0000000000', 'tools/list'),
    ]) {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain(
        `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      );
    }
  });

  test('a browser is sent to the docs, a program is not', async () => {
    const { app } = await harness();
    const get = (headers: Record<string, string>, method = 'GET') =>
      app.request('/mcp', { method, headers });
    const html = 'text/html,application/xhtml+xml,*/*;q=0.8';
    const browser = await get({ accept: html });
    expect(browser.status).toBe(302);
    expect(browser.headers.get('location')).toEndWith('/docs/mcp.md');
    for (const response of [
      await get({ accept: 'text/event-stream' }),
      await get({ accept: '*/*' }),
      await get({}),
      await get({ accept: html }, 'POST'),
      await get({ accept: html, authorization: 'Bearer og_mcp_nope' }),
    ]) {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
    }
  });

  test('refuses an expired token, another audience, a revoked one and a refresh token', async () => {
    const { app, db, tokens, rpc } = await harness();
    const status = async (token: string) => (await rpc(token, 'tools/list')).status;
    const one = await tokens();
    expect(await status(one.refresh_token)).toBe(401);
    await db.execute("UPDATE mcp_oauth_grants SET resource = 'https://other.example/mcp'");
    expect(await status(one.access_token)).toBe(401);
    await db.execute({ sql: 'UPDATE mcp_oauth_grants SET resource = ?', args: [RESOURCE] });
    expect(await status(one.access_token)).toBe(200);

    expect((await app.request(`${OAUTH}/revoke`, form({ token: one.access_token }))).status).toBe(
      200,
    );
    expect(await status(one.access_token)).toBe(401);
    expect((await app.request(`${OAUTH}/revoke`, form({ token: 'nope' }))).status).toBe(200);

    const two = await tokens();
    await db.execute("UPDATE mcp_oauth_tokens SET expires_at = '2000-01-01T00:00:00.000Z'");
    expect(await status(two.access_token)).toBe(401);
  });

  test('the token opens nothing but /mcp', async () => {
    const { app, tokens } = await harness();
    const { access_token } = await tokens();
    for (const path of ['campaigns', 'api-keys', 'auth/me']) {
      const response = await app.request(`/api/v1/${path}`, {
        headers: { authorization: `Bearer ${access_token}` },
      });
      expect(response.status).toBe(401);
    }
  });

  test('ends with the membership, the account and the password', async () => {
    const { db, tokens, rpc, cookieFor } = await harness();
    const { access_token } = await tokens();
    const status = async () => (await rpc(access_token, 'tools/list')).status;
    await db.execute("UPDATE users SET status = 'suspended'");
    expect(await status()).toBe(401);
    await db.execute("UPDATE users SET status = 'active'");
    expect(await status()).toBe(200);
    const reset = await mintPasswordResetToken(db, 'test@example.com');
    await resetPassword(db, reset?.token ?? '', 'a much longer password');
    expect(await status()).toBe(401);

    // The reset signed every browser out, so connect again from a new session.
    const again = await tokens({}, await cookieFor(SEED.userId));
    await db.execute('DELETE FROM organization_members');
    expect((await rpc(again.access_token, 'tools/list')).status).toBe(401);
  });

  test('initializes and lists every hosted tool with honest hints', async () => {
    const { rpc, tokens } = await harness();
    const { access_token } = await tokens();
    const init = (await (
      await rpc(access_token, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      })
    ).json()) as { result: { serverInfo: { name: string } } };
    expect(init.result.serverInfo.name).toBe('outreachgraph');

    const { result } = (await (await rpc(access_token, 'tools/list')).json()) as {
      result: {
        ttlMs: number;
        cacheScope: string;
        resultType: string;
        tools: {
          name: string;
          annotations: Record<string, boolean>;
          inputSchema: { properties?: Record<string, unknown> };
          securitySchemes: { scopes: string[] }[];
        }[];
      };
    };
    expect(result).toMatchObject({ resultType: 'complete', cacheScope: 'private' });
    expect(result.ttlMs).toBeGreaterThan(0);
    expect(result.tools.length).toBe(HOSTED_TOOLS.length);
    // The function limit of the models behind ChatGPT.
    expect(result.tools.length).toBeLessThan(128);
    const by = new Map(result.tools.map((tool) => [tool.name, tool]));
    for (const name of ['approve', 'reply_to_thread', 'suppress', 'cancel_booking']) {
      expect(by.get(name)?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });
    }
    expect(by.get('list_inbox')?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(by.get('approve')?.securitySchemes[0]?.scopes).toEqual(['outreach:write']);
    for (const name of ['allow_screened_lead', 'run_planner', 'add_webhook', 'redeem_credit_code'])
      expect(by.has(name)).toBe(false);
    expect(by.get('start_product_campaigns')?.inputSchema.properties?.autopilot).toBeUndefined();
    expect(by.get('add_leads_to_campaign')?.inputSchema.properties?.allowFlagged).toBeUndefined();
    expect(by.get('create_cadence')?.inputSchema.properties?.status).toBeUndefined();
  });

  test('a tool marked read-only never leaves the row counts changed', async () => {
    const { db, tokens, call } = await harness();
    const { access_token } = await tokens();
    const tables = [
      'campaigns',
      'recommendations',
      'approvals',
      'actions',
      'jobs',
      'deals',
      'drafts',
    ];
    const counts = async () => {
      const out: Record<string, number> = {};
      for (const table of tables) {
        const { rows } = await db
          .execute(`SELECT COUNT(*) AS n FROM ${table}`)
          .catch(() => ({ rows: [{ n: -1 }] }));
        out[table] = Number(rows[0]?.n);
      }
      return out;
    };
    const before = await counts();
    for (const { tool } of HOSTED_TOOLS.filter((entry) => entry.tool.readOnly)) {
      if (tool.name === 'check_mailbox_dns') continue; // looks a domain up
      await call(access_token, tool.name, {
        campaignId: SEED.campaignId,
        personId: SEED.personId,
        recommendationId: SEED.recommendationId,
        offeringId: SEED.offeringId,
        cadenceId: 'cad_x',
        batchId: 'bat_x',
        taskId: 'imp_x',
        workflowId: 'wfl_x',
        dealId: 'dea_x',
      });
    }
    expect(await counts()).toEqual(before);
  });

  test('a person sees their own workspace and nobody else’s', async () => {
    const { db, tokens, call, cookieFor } = await harness();
    const other = await registerUser(db, {
      email: 'b@example.com',
      password: 'another long password',
      organizationName: 'Other Org',
    });
    await db.execute({
      sql: 'UPDATE users SET email_verified_at = ? WHERE id = ?',
      args: [now(), other.userId],
    });
    const a = await tokens();
    const b = await tokens({}, await cookieFor(other.userId));

    const mine = await call(a.access_token, 'list_campaigns');
    const theirs = await call(b.access_token, 'list_campaigns');
    expect(mine.text).toContain(SEED.campaignId);
    expect(mine.text).not.toContain(other.campaignId);
    expect(theirs.text).toContain(other.campaignId);
    expect(theirs.text).not.toContain(SEED.campaignId);

    expect((await call(b.access_token, 'find_prospects')).text).not.toContain(SEED.personId);
    expect((await call(b.access_token, 'list_recommendations')).text).not.toContain(
      SEED.recommendationId,
    );
    expect(
      (await call(b.access_token, 'get_signals', { personId: SEED.personId })).text,
    ).not.toContain(SEED.signalId);
    for (const [name, args] of [
      ['get_campaign', { campaignId: SEED.campaignId }],
      ['get_thread', { personId: SEED.personId }],
      ['approve', { recommendationId: SEED.recommendationId }],
      ['skip_recommendation', { recommendationId: SEED.recommendationId }],
      ['set_campaign_status', { campaignId: SEED.campaignId, status: 'paused' }],
    ] as const) {
      expect((await call(b.access_token, name, args)).failed).toBe(true);
    }
  });

  test('a read-only connection is offered no writes and cannot make one', async () => {
    const { tokens, rpc } = await harness();
    const { access_token, scope } = await tokens({ scope: 'outreach:read offline_access' });
    expect(scope).toBe('outreach:read');
    const { result } = (await (await rpc(access_token, 'tools/list')).json()) as {
      result: { tools: { annotations: { readOnlyHint: boolean } }[] };
    };
    expect(result.tools.length).toBeGreaterThan(10);
    expect(result.tools.every((tool) => tool.annotations.readOnlyHint)).toBe(true);
    const refused = await rpc(access_token, 'tools/call', {
      name: 'approve',
      arguments: { recommendationId: SEED.recommendationId },
    });
    expect(refused.status).toBe(403);
    expect(refused.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
  });

  test('an id cannot steer a call to another route', async () => {
    const { db, tokens, call } = await harness();
    const { access_token } = await tokens();
    for (const id of ['..', '../api-keys', 'approve-all?x=', 'x/../../api-keys', '%2e%2e', 'a#b']) {
      for (const [name, key] of [
        ['get_thread', 'personId'],
        ['approve', 'recommendationId'],
        ['get_campaign', 'campaignId'],
        ['get_deal', 'dealId'],
      ] as const) {
        const { failed, text } = await call(access_token, name, { [key]: id });
        expect(failed).toBe(true);
        expect(text).not.toContain('"keys"');
      }
    }
    expect(
      (await call(access_token, 'list_workflow_runs', { workflowId: 'x', runId: '..' })).failed,
    ).toBe(true);
    expect((await db.execute('SELECT COUNT(*) AS n FROM approvals')).rows[0]?.n).toBe(0);
  });
});

describe('unattended sending stays with the person', () => {
  test('a paused autopilot campaign can be paused from chat but not resumed', async () => {
    const { db, tokens, call } = await harness();
    const { access_token } = await tokens();
    const set = (status: string) =>
      call(access_token, 'set_campaign_status', { campaignId: SEED.campaignId, status });
    const mode = (value: string) =>
      db.execute({
        sql: 'UPDATE campaigns SET approval_mode = ? WHERE id = ?',
        args: [value, SEED.campaignId],
      });

    await mode('trusted_automation');
    expect((await set('paused')).failed).toBe(false);
    const refused = await set('active');
    expect(refused.failed).toBe(true);
    expect(refused.text).toContain('web app');
    await mode('draft_and_approve');
    expect((await set('active')).failed).toBe(false);
  });

  test('switches a model adds by hand do not get through', async () => {
    const { db, tokens, call } = await harness();
    const { access_token } = await tokens();
    await call(access_token, 'create_campaign', {
      input: 'dental clinics in Ohio',
      sourceUrl: 'https://example.com',
      autopilot: true,
    });
    await call(access_token, 'create_cadence', {
      name: 'Plan',
      status: 'active',
      steps: [{ network: 'email', action: 'send_email', delayHours: 0, intent: 'Say hello' }],
    });
    const { rows } = await db.execute(
      "SELECT id FROM campaigns WHERE approval_mode = 'trusted_automation'",
    );
    expect(rows.length).toBe(0);
    const plans = await db.execute('SELECT status FROM cadences');
    expect(plans.rows.map((row) => row.status)).toEqual(['draft']);
  });

  test('a workflow on autopilot cannot be published or resumed from chat', async () => {
    const { app, db, cookie, tokens, call } = await harness();
    const { access_token } = await tokens();
    const post = (path: string, body: object = {}) =>
      app.request(`/api/v1/workflows${path}`, json(body, { cookie }));
    const made = (await (
      await post('', { templateId: 'engineering-contract-acquisition' })
    ).json()) as {
      workflow: { id: string; definition: { nodes: { type: string; config: object }[] } };
    };
    const { id } = made.workflow;
    const row = (
      await db.execute({ sql: 'SELECT definition_json FROM workflows WHERE id = ?', args: [id] })
    ).rows[0];
    const definition = JSON.parse(String(row?.definition_json)) as {
      nodes: { type: string; config: Record<string, unknown> }[];
    };
    for (const node of definition.nodes) {
      if (node.type === 'approval') node.config.mode = 'autopilot';
    }
    const edited = await app.request(`/api/v1/workflows/${id}`, {
      ...json({ definition }, { cookie }),
      method: 'PATCH',
    });
    expect(edited.status).toBe(200);
    const refused = await call(access_token, 'publish_workflow', { workflowId: id });
    expect(refused.failed).toBe(true);
    expect(refused.text).toContain('web app');

    expect((await post(`/${id}/publish`)).status).toBe(200);
    expect((await call(access_token, 'pause_workflow', { workflowId: id })).failed).toBe(false);
    for (const name of ['resume_workflow', 'run_workflow']) {
      const answer = await call(access_token, name, { workflowId: id });
      expect(answer.failed).toBe(true);
      expect(answer.text).toContain('web app');
    }
  });

  test('a workflow cannot raise its campaign’s sending limit from chat', async () => {
    const { app, db, cookie, tokens, call } = await harness();
    const { access_token } = await tokens();
    const made = (await (
      await app.request(
        '/api/v1/workflows',
        json({ templateId: 'engineering-contract-acquisition' }, { cookie }),
      )
    ).json()) as { workflow: { id: string } };
    const workflowId = made.workflow.id;
    const limit = (value: number) =>
      db.execute({
        sql: 'UPDATE campaigns SET budget_json = ? WHERE id = ?',
        args: [JSON.stringify({ maxActionsPerDay: value }), SEED.campaignId],
      });
    await db.execute({
      sql: 'UPDATE workflows SET campaign_id = ? WHERE id = ?',
      args: [SEED.campaignId, workflowId],
    });
    await limit(1);
    const refused = await call(access_token, 'publish_workflow', { workflowId });
    expect(refused.failed).toBe(true);
    expect(refused.text).toContain('sending limits');
    await limit(100_000);
    expect((await call(access_token, 'publish_workflow', { workflowId })).failed).toBe(false);
  });

  test('a suppressed person cannot be written to', async () => {
    const { db, tokens, call } = await harness();
    const { access_token } = await tokens();
    expect((await call(access_token, 'suppress', { personId: SEED.personId })).failed).toBe(false);
    const answer = await call(access_token, 'approve', { recommendationId: SEED.recommendationId });
    expect(answer.failed).toBe(true);
    expect((await db.execute('SELECT COUNT(*) AS n FROM actions')).rows[0]?.n).toBe(0);
  });
});

test('a person can see and end their connections', async () => {
  const { app, cookie, cookieFor, db, tokens, rpc } = await harness();
  const { access_token } = await tokens();
  const page = await (await app.request(`${OAUTH}/connections`, { headers: { cookie } })).text();
  expect(page).toContain('claude.ai');
  expect(page).toContain(RESOURCE);
  const body = { id: hidden(page, 'id'), csrf: hidden(page, 'csrf') };

  const other = await registerUser(db, {
    email: 'c@example.com',
    password: 'yet another password',
  });
  const theirs = await cookieFor(other.userId);
  const theirPage = await (
    await app.request(`${OAUTH}/connections`, { headers: { cookie: theirs } })
  ).text();
  expect(theirPage).not.toContain(body.id);
  const post = (as: string, origin = ORIGIN) =>
    app.request(`${OAUTH}/connections`, form(body, { cookie: as, origin }));
  expect((await post(theirs)).status).toBe(403);
  expect((await post(cookie, 'https://evil.example')).status).toBe(403);
  expect((await rpc(access_token, 'tools/list')).status).toBe(200);
  expect((await post(cookie)).status).toBe(303);
  expect((await rpc(access_token, 'tools/list')).status).toBe(401);
});
