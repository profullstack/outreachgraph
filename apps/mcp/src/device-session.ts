import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { configFromEnv, type ApiConfig } from './client';
import { deviceLogin, type DeviceSession } from './vendor/auth-system-device.js';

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

export async function deviceAuthCommand(action: string | undefined): Promise<string> {
  if (action === 'status') {
    const s = await load();
    return s && s.expires_at > Date.now()
      ? `Signed in to ${s.issuer} for campaign drafting until ${new Date(s.expires_at).toISOString()}.`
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
    await rm(file(), { force: true });
    return 'Device login revoked and removed.';
  }
  if (action !== 'login') throw new Error('Usage: og auth login|status|logout');
  const previous = await load();
  if (previous && previous.expires_at > Date.now())
    throw new Error('Already signed in. Run og auth logout first.');
  const site = origin();
  await deviceLogin({
    issuer: site,
    clientId,
    scope: 'campaigns:draft',
    deviceAuthorizationEndpoint: site + '/api/v1/cli/device/start',
    tokenEndpoint: site + '/api/v1/cli/device/token',
    revocationEndpoint: site + '/api/v1/cli/device/revoke',
    store: {
      save: async (session) => {
        const path = file();
        await mkdir(dirname(path), { mode: 0o700, recursive: true });
        const tmp = path + '.' + randomBytes(8).toString('hex');
        try {
          await writeFile(tmp, JSON.stringify(session), { mode: 0o600, flag: 'wx' });
          await rename(tmp, path);
        } finally {
          await rm(tmp, { force: true });
        }
      },
    },
    prompt: (p) =>
      console.error(
        `Open ${p.verificationUri} in your own browser. Enter code ${p.userCode}. Expires in ${p.expiresIn} seconds.`,
      ),
  });
  return 'Signed in for campaign drafting only. No sending access.';
}
