import { randomBytes } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { configFromEnv, type ApiConfig } from './client';
import {
  deviceLogin,
  type DeviceSession,
  type PendingDevice,
} from './vendor/auth-system-device.js';

const file = () =>
  join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'outreachgraph',
    'device-auth.json',
  );
const origin = () =>
  new URL(process.env.OUTREACHGRAPH_API_URL ?? process.env.API_URL ?? 'https://outreachgraph.com')
    .origin;
const clientId = 'outreachgraph-cli';

async function load(): Promise<DeviceSession | undefined> {
  try {
    const s = JSON.parse(await readFile(file(), 'utf8')) as DeviceSession;
    if (
      s.issuer !== origin() ||
      s.client_id !== clientId ||
      s.scope !== 'campaigns:draft' ||
      !/^og_device_[A-Za-z0-9_-]{43}$/.test(s.access_token) ||
      !Number.isFinite(s.expires_at)
    )
      return undefined;
    return s;
  } catch {
    return undefined;
  }
}

export async function configWithDevice(): Promise<ApiConfig> {
  if (process.env.OUTREACHGRAPH_API_TOKEN || process.env.API_TOKEN) return configFromEnv();
  const s = await load();
  if (!s || s.expires_at <= Date.now()) return configFromEnv();
  return { baseUrl: s.issuer, token: s.access_token };
}

const pendingFile = () => file() + '.pending';
const scope = 'campaigns:draft';

async function savePrivate(path: string, data: unknown, exclusive = false) {
  await mkdir(dirname(path), { mode: 0o700, recursive: true });
  const tmp = path + '.' + randomBytes(8).toString('hex');
  try {
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    // Publish a complete checkpoint without overwriting another login's grant.
    if (exclusive) await link(tmp, path);
    else await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

type Pending = PendingDevice & { issuer: string; clientId: string; scope: string };

function validatePending(p: Pending) {
  if (
    p?.issuer !== origin() ||
    p.clientId !== clientId ||
    p.scope !== scope ||
    p.grant?.verification_uri !== origin() + '/api/v1/cli/device/approve' ||
    !/^[A-Za-z0-9_-]{43}$/.test(p.grant.device_code) ||
    !/^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(p.grant.user_code) ||
    !Number.isFinite(p.deadline) ||
    p.deadline > Date.now() + 600000 ||
    !Number.isFinite(p.grant.expires_in) ||
    p.grant.expires_in <= 0 ||
    p.grant.expires_in > 600
  )
    throw new Error('Invalid pending login or different issuer. Check your configuration.');
}

async function pending(): Promise<Pending | undefined> {
  let raw: string;
  try {
    raw = await readFile(pendingFile(), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  let p: Pending;
  try {
    p = JSON.parse(raw);
  } catch {
    throw new Error('Unreadable pending login. Use og auth logout to clear it.');
  }
  validatePending(p);
  if (p.deadline > Date.now()) return p;
  await rm(pendingFile(), { force: true });
}

type Transport = Pick<Parameters<typeof deviceLogin>[0], 'fetch' | 'sleep'>;

export async function deviceAuthCommand(
  action: string | undefined,
  transport: Transport = {},
): Promise<string> {
  if (action === 'status') {
    const s = await load();
    if (s && s.expires_at > Date.now())
      return `Signed in to ${s.issuer} for campaign drafting until ${new Date(s.expires_at).toISOString()}.`;
    const p = await pending();
    return p
      ? `Login pending until ${new Date(p.deadline).toISOString()}. Run og auth resume.`
      : 'No active device login. Run og auth login.';
  }
  if (action === 'logout') {
    const s = await load();
    if (s) {
      const response = await fetch(origin() + '/api/v1/cli/device/revoke', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, token: s.access_token }),
      });
      if (!response.ok) throw new Error('Could not revoke the device credential. Retry logout.');
    }
    await rm(pendingFile(), { force: true });
    await rm(file(), { force: true });
    return 'Device login revoked and removed.';
  }
  if (action !== 'login' && action !== 'start' && action !== 'resume')
    throw new Error('Usage: og auth login|start|resume|status|logout');
  const previous = await load();
  if (previous && previous.expires_at > Date.now())
    throw new Error('Already signed in. Run og auth logout first.');
  const site = origin();
  let current = await pending();
  if (action === 'resume' && !current)
    throw new Error('No unexpired pending request. No new code was generated.');
  const clear = async () => {
    if (current && (await pending())?.grant.device_code === current.grant.device_code)
      await rm(pendingFile(), { force: true });
  };
  try {
    await deviceLogin({
      ...transport,
      issuer: site,
      clientId,
      scope,
      resume: current,
      startOnly: action === 'start',
      checkpoint: async ({ grant, deadline }) => {
        const next = { issuer: site, clientId, scope, grant, deadline };
        validatePending(next);
        await savePrivate(pendingFile(), next, true);
        current = next;
      },
      deviceAuthorizationEndpoint: site + '/api/v1/cli/device/start',
      tokenEndpoint: site + '/api/v1/cli/device/token',
      revocationEndpoint: site + '/api/v1/cli/device/revoke',
      store: {
        save: async (session) => {
          if (
            session.scope !== scope ||
            !/^og_device_[A-Za-z0-9_-]{43}$/.test(session.access_token)
          )
            throw new Error('Unexpected device credential or scope.');
          if (!current || (await pending())?.grant.device_code !== current.grant.device_code)
            throw new Error('Device login was cancelled or expired.');
          await savePrivate(file(), session);
        },
      },
      prompt: (p) => {
        if (action === 'resume') return;
        console.error(
          `Open ${p.verificationUri} in your own browser. Enter code ${p.userCode}. Expires in ${p.expiresIn} seconds.`,
        );
      },
    });
  } catch (e) {
    if (
      ['access_denied', 'expired_token', 'invalid_grant'].includes(
        (e as NodeJS.ErrnoException).code ?? '',
      )
    )
      await clear();
    throw e;
  }
  if (action === 'start') return 'Waiting for browser approval. Run og auth resume after approval.';
  await clear();
  return 'Signed in for campaign drafting only. No sending access.';
}
