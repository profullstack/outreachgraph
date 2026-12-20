import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceAuthCommand } from './device-session';

const issuer = 'https://outreachgraph.test';
const secret = 'd'.repeat(43);
const grant = {
  device_code: secret,
  verification_uri: issuer + '/api/v1/cli/device/approve',
  user_code: 'ABCDE-FGHJK',
  expires_in: 600,
  interval: 5,
};
const token = {
  access_token: 'og_device_' + 'x'.repeat(43),
  scope: 'campaigns:draft',
  token_type: 'Bearer',
  expires_in: 3600,
};
const saved = {
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  OUTREACHGRAPH_API_URL: process.env.OUTREACHGRAPH_API_URL,
};
let dir: string;
let session: string;
let pending: string;
let prompts: string[];
let restore: () => void;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'og-auth-'));
  process.env.XDG_CONFIG_HOME = dir;
  process.env.OUTREACHGRAPH_API_URL = issuer;
  session = join(dir, 'outreachgraph', 'device-auth.json');
  pending = session + '.pending';
  prompts = [];
  const output = spyOn(console, 'error').mockImplementation((line) => {
    prompts.push(String(line));
  });
  restore = () => output.mockRestore();
});
afterEach(async () => {
  restore();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(dir, { recursive: true, force: true });
});

function simulate(...results: (Response | Error)[]) {
  const requests: string[] = [];
  const waits: number[] = [];
  const run = (action: string) =>
    deviceAuthCommand(action, {
      fetch: async (url, init) => {
        if (requests.length > 10) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        requests.push(url + '?' + String(init.body));
        const result = results.shift();
        if (result instanceof Error) throw result;
        return result ?? new Response('', { status: 401 });
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
  return { run, requests, waits };
}
const fail = (error: string) => Response.json({ error }, { status: 400 });

test('start persists one private request and resume polls only that grant after restart', async () => {
  const first = simulate(Response.json(grant));
  await first.run('start');
  expect((await stat(pending)).mode & 0o777).toBe(0o600);
  const initial = await readFile(pending, 'utf8');
  const restarted = simulate(fail('authorization_pending'), Response.json(token));
  expect(await restarted.run('status')).toContain('pending');
  await restarted.run('start');
  expect(await readFile(pending, 'utf8')).toBe(initial);
  expect(prompts).toHaveLength(2);
  for (const line of prompts) {
    expect(line).toContain(grant.user_code);
    expect(line).not.toContain(secret);
  }
  expect(await restarted.run('resume')).toContain('No sending access');
  expect(first.requests).toHaveLength(1);
  expect(restarted.requests).toHaveLength(2);
  for (const url of restarted.requests) {
    expect(url).toContain('/token?');
    expect(url).toContain('device_code=' + secret);
  }
  expect(await restarted.run('status')).toContain('Signed in');
  expect((await stat(session)).mode & 0o777).toBe(0o600);
  expect(await Bun.file(pending).exists()).toBe(false);
});

test('transport and service outages back off without another start or prompt', async () => {
  const t = simulate(
    Response.json(grant),
    new Error('offline'),
    new Response(null, { status: 503 }),
    fail('slow_down'),
    Response.json(token),
  );
  await t.run('login');
  expect(t.waits).toEqual([5000, 10000, 20000, 10000]);
  expect(prompts).toHaveLength(1);
  expect(t.requests.filter((s) => s.includes('/start?'))).toHaveLength(1);
});

for (const error of ['access_denied', 'expired_token', 'invalid_grant']) {
  test(error + ' ends the grant without rotating the code', async () => {
    const t = simulate(Response.json(grant), fail(error));
    await t.run('start');
    await expect(t.run('resume')).rejects.toThrow(error.replaceAll('_', ' '));
    await expect(t.run('resume')).rejects.toThrow('No unexpired');
    expect(t.requests).toHaveLength(2);
    expect(await Bun.file(session).exists()).toBe(false);
  });
}

test('never sends a stored device secret to a different origin or past expiry', async () => {
  const t = simulate(Response.json(grant));
  await t.run('start');
  process.env.OUTREACHGRAPH_API_URL = 'https://other.test';
  await expect(t.run('resume')).rejects.toThrow('different issuer');
  process.env.OUTREACHGRAPH_API_URL = issuer;
  const state = JSON.parse(await readFile(pending, 'utf8'));
  await writeFile(pending, JSON.stringify({ ...state, deadline: Date.now() - 1 }));
  await expect(t.run('resume')).rejects.toThrow('No unexpired');
  expect(t.requests).toHaveLength(1);
  expect(await Bun.file(pending).exists()).toBe(false);
});

test('logout clears a pending request and unexpected scopes are never saved', async () => {
  const t = simulate(Response.json(grant), Response.json({ ...token, scope: 'other' }));
  await t.run('start');
  await expect(t.run('resume')).rejects.toThrow('Unexpected device credential');
  expect(await Bun.file(session).exists()).toBe(false);
  await t.run('logout');
  await expect(t.run('resume')).rejects.toThrow('No unexpired');
  expect(t.requests).toHaveLength(2);
});
