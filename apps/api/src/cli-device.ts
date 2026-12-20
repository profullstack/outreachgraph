import { randomBytes, randomInt } from 'node:crypto';
import { now, queryOne, type Client } from '@outreachgraph/db';
import { hashToken, isEmailVerified, membershipForWorkspace } from './auth';
import { canApprove, type RequestActor } from './context';

const SCOPE = 'campaigns:draft';
export const DEVICE_CLIENT = 'outreachgraph-cli';
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const DEVICE_TTL = 600;
const ACCESS_TTL = 3600;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const DEVICE_PREFIX = 'og_device_';

/** Public format prefix; every credential is generated from 256 random bits. */
function mintDeviceToken(): string {
  return `${DEVICE_PREFIX}${randomBytes(32).toString('base64url')}`;
}
const iso = (offset: number) => new Date(Date.now() + offset * 1000).toISOString();

export async function startDevice(db: Client, origin: string) {
  const deviceCode = randomBytes(32).toString('base64url');
  const code = Array.from({ length: 10 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
  await db.execute({
    sql: 'DELETE FROM cli_device_grants WHERE expires_at <= ? AND (token_expires_at IS NULL OR token_expires_at <= ?)',
    args: [now(), now()],
  });
  await db.execute({
    sql: `INSERT INTO cli_device_grants
      (device_hash, user_code_hash, status, expires_at, next_poll_at)
      VALUES (?, ?, 'pending', ?, ?)`,
    args: [await hashToken(deviceCode), await hashToken(code), iso(DEVICE_TTL), iso(5)],
  });
  return {
    device_code: deviceCode,
    user_code: code.slice(0, 5) + '-' + code.slice(5),
    verification_uri: origin + '/api/v1/cli/device/approve',
    expires_in: DEVICE_TTL,
    interval: 5,
  };
}

export async function approveDevice(
  db: Client,
  actor: RequestActor,
  raw: string,
  approved: boolean,
) {
  if (
    actor.credential !== 'session' ||
    !canApprove(actor) ||
    !(await isEmailVerified(db, actor.userId))
  )
    return false;
  const code = raw.toUpperCase().replace(/[- ]/g, '');
  if (!/^[A-Z2-9]{10}$/.test(code)) return false;
  const result = await db.execute({
    sql: `UPDATE cli_device_grants SET status = ?, user_id = ?, workspace_id = ?
      WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?`,
    args: [
      approved ? 'approved' : 'denied',
      actor.userId,
      actor.workspaceId,
      await hashToken(code),
      now(),
    ],
  });
  return result.rowsAffected === 1;
}

export async function pollDevice(db: Client, deviceCode: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(deviceCode)) return { error: 'invalid_grant' } as const;
  const hash = await hashToken(deviceCode);
  const row = await queryOne<{
    status: string;
    expires_at: string;
    next_poll_at: string;
    interval_seconds: number;
    user_id: string | null;
    workspace_id: string | null;
  }>(
    db,
    'SELECT status, expires_at, next_poll_at, interval_seconds, user_id, workspace_id FROM cli_device_grants WHERE device_hash = ?',
    [hash],
  );
  if (!row) return { error: 'invalid_grant' } as const;
  if (row.expires_at <= now()) return { error: 'expired_token' } as const;
  if (row.status === 'denied') return { error: 'access_denied' } as const;
  if (row.status !== 'pending' && row.status !== 'approved')
    return { error: 'invalid_grant' } as const;
  const stamp = now();
  if (row.next_poll_at > stamp) {
    const interval = Math.min(60, Number(row.interval_seconds) + 5);
    await db.execute({
      sql: 'UPDATE cli_device_grants SET interval_seconds = ?, next_poll_at = ? WHERE device_hash = ? AND next_poll_at = ?',
      args: [interval, iso(interval), hash, row.next_poll_at],
    });
    return { error: 'slow_down' } as const;
  }
  const claim = await db.execute({
    sql: 'UPDATE cli_device_grants SET next_poll_at = ? WHERE device_hash = ? AND next_poll_at = ?',
    args: [iso(Number(row.interval_seconds)), hash, row.next_poll_at],
  });
  if (claim.rowsAffected !== 1) return { error: 'slow_down' } as const;
  if (row.status === 'pending') return { error: 'authorization_pending' } as const;
  if (!row.user_id || !row.workspace_id) return { error: 'access_denied' } as const;
  const membership = await membershipForWorkspace(db, row.user_id, row.workspace_id);
  if (!membership || membership.role === 'viewer' || !(await isEmailVerified(db, row.user_id)))
    return { error: 'access_denied' } as const;
  const token = mintDeviceToken();
  const result = await db.execute({
    sql: `UPDATE cli_device_grants SET status = 'consumed', token_hash = ?, token_expires_at = ?
      WHERE device_hash = ? AND status = 'approved' AND expires_at > ?`,
    args: [await hashToken(token), iso(ACCESS_TTL), hash, now()],
  });
  if (result.rowsAffected !== 1) return { error: 'invalid_grant' } as const;
  return {
    access_token: token,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL,
    scope: SCOPE,
  } as const;
}

export function presentedDevice(request: Request): string | undefined {
  const match = /^Bearer (og_device_[A-Za-z0-9_-]{43})$/.exec(
    request.headers.get('authorization') ?? '',
  );
  return match?.[1];
}

export async function deviceActor(db: Client, token: string): Promise<RequestActor | undefined> {
  const row = await queryOne<{ user_id: string; workspace_id: string }>(
    db,
    "SELECT user_id, workspace_id FROM cli_device_grants WHERE token_hash = ? AND status = 'consumed' AND token_expires_at > ?",
    [await hashToken(token), now()],
  );
  if (!row || !(await isEmailVerified(db, row.user_id))) return undefined;
  const membership = await membershipForWorkspace(db, row.user_id, row.workspace_id);
  if (!membership || membership.role === 'viewer') return undefined;
  return { ...membership, userId: row.user_id, credential: 'device' };
}

export async function revokeDevice(db: Client, token: string) {
  await db.execute({
    sql: "UPDATE cli_device_grants SET status = 'revoked' WHERE token_hash = ? AND status = 'consumed'",
    args: [await hashToken(token)],
  });
}

/** Narrow opt-in: nothing can send, change credentials or modify settings. */
export function deviceMayAccess(request: Request): boolean {
  const path = new URL(request.url).pathname;
  if (request.method === 'GET')
    return /^\/api\/v1\/(?:auth\/me|products|campaigns(?:\/[A-Za-z0-9_-]+)?|cadences(?:\/[A-Za-z0-9_-]+(?:\/variants)?)?)$/.test(
      path,
    );
  return request.method === 'POST' && /^\/api\/v1\/(?:campaigns|cadences)$/.test(path);
}
