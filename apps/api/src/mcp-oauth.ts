/**
 * OAuth 2.1 for the hosted MCP server.
 *
 * Public clients only, PKCE always, one resource. The rules that matter:
 *
 *   - A redirect goes only to the chat apps we serve, or to a loopback port on
 *     the person's own computer. Registration is open, so the list is the
 *     thing that stops a stranger registering "ChatGPT" and collecting codes.
 *   - Tokens name the resource they were issued for and `/mcp` checks it. They
 *     are not accepted anywhere else: `/api/v1` does not know the prefix.
 *   - Refresh tokens rotate. A spent code or refresh token seen again means
 *     two parties hold it, so the whole grant is revoked.
 *   - The database keeps digests, never a code or a token.
 */

import { createHash } from 'node:crypto';
import { newId } from '@outreachgraph/domain';
import { now, queryAll, queryOne, type Client } from '@outreachgraph/db';
import { hashToken, isEmailVerified, membershipForWorkspace, mintSessionToken } from './auth';
import type { RequestActor } from './context';

export const READ_SCOPE = 'outreach:read';
export const WRITE_SCOPE = 'outreach:write';
export const SCOPES = [READ_SCOPE, WRITE_SCOPE] as const;

export const ACCESS_PREFIX = 'og_mcp_';
const REFRESH_PREFIX = 'og_mcpr_';
const CODE_PREFIX = 'og_mcpc_';

export const ACCESS_TTL = 3600;
const REFRESH_TTL = 60 * 86_400;
const CODE_TTL = 300;
/** A registration nobody signed in with is dropped after this long. */
const UNUSED_CLIENT_DAYS = 90;

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 401 = 400,
  ) {
    super(message);
  }
}

const iso = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

// ----------------------------------------------------------- redirect URIs

const EXACT_REDIRECTS: ReadonlySet<string> = new Set([
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
]);
const CHATGPT_CONNECTOR = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;
// Matched on the raw string: a URL parser would first forgive the userinfo,
// backslashes and stray characters this has to refuse.
const LOOPBACK =
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?(\/[A-Za-z0-9._~\/-]*)?$/;

export function isAllowedRedirect(uri: string): boolean {
  if (EXACT_REDIRECTS.has(uri) || CHATGPT_CONNECTOR.test(uri)) return true;
  const loopback = LOOPBACK.exec(uri);
  return loopback !== null && Number(loopback[2] ?? 80) <= 65_535;
}

/** Registered exactly; a loopback port may differ, because a CLI picks a free one. */
function redirectMatches(registered: readonly string[], uri: string): boolean {
  if (!isAllowedRedirect(uri)) return false;
  if (registered.includes(uri)) return true;
  const asked = LOOPBACK.exec(uri);
  if (!asked) return false;
  return registered.some((candidate) => {
    const known = LOOPBACK.exec(candidate);
    return known !== null && known[1] === asked[1] && (known[3] ?? '/') === (asked[3] ?? '/');
  });
}

// ----------------------------------------------------------------- clients

export interface OAuthClient {
  readonly id: string;
  readonly name: string;
  readonly redirectUris: readonly string[];
}

export async function registerClient(db: Client, body: Record<string, unknown>) {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must list one to ten addresses');
  }
  for (const uri of uris) {
    if (typeof uri !== 'string' || uri.length > 500 || !isAllowedRedirect(uri)) {
      throw new OAuthError(
        'invalid_redirect_uri',
        'only ChatGPT, Claude and loopback redirect addresses can be registered',
      );
    }
  }
  const redirectUris = [...new Set(uris as string[])];
  const name =
    (typeof body.client_name === 'string' ? body.client_name : '')
      .replace(/[\p{C}\s]+/gu, ' ')
      .trim()
      .slice(0, 80) || 'Unnamed app';

  await db.execute({
    sql: `DELETE FROM mcp_oauth_clients
           WHERE created_at < ? AND id NOT IN (SELECT client_id FROM mcp_oauth_grants)`,
    args: [iso(-UNUSED_CLIENT_DAYS * 86_400)],
  });
  const id = newId('mcpClient');
  const stamp = now();
  await db.execute({
    sql: `INSERT INTO mcp_oauth_clients (id, name, redirect_uris_json, created_at)
          VALUES (?, ?, ?, ?)`,
    args: [id, name, JSON.stringify(redirectUris), stamp],
  });

  // Whatever the request asked for, this is a public client: RFC 7591 lets the
  // server replace a value as long as it says what was registered.
  return {
    client_id: id,
    client_id_issued_at: Math.floor(Date.parse(stamp) / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: SCOPES.join(' '),
  };
}

async function loadClient(db: Client, id: string): Promise<OAuthClient | undefined> {
  const row = await queryOne<{ id: string; name: string; redirect_uris_json: string }>(
    db,
    'SELECT id, name, redirect_uris_json FROM mcp_oauth_clients WHERE id = ?',
    [id],
  );
  if (!row) return undefined;
  return {
    id: row.id,
    name: row.name,
    redirectUris: JSON.parse(row.redirect_uris_json) as string[],
  };
}

// ----------------------------------------------------------- authorization

export interface AuthorizeRequest {
  readonly client: OAuthClient;
  readonly redirectUri: string;
  readonly state: string | undefined;
  readonly scope: string;
  readonly challenge: string;
  readonly resource: string;
}

/** What `/authorize` makes of a request: go on, or answer the client, or neither. */
export type AuthorizeCheck =
  | { readonly kind: 'ok'; readonly request: AuthorizeRequest }
  /** The redirect address is good, so the client is told. */
  | { readonly kind: 'redirect'; readonly to: string }
  /** It is not, so nobody is sent anywhere. */
  | { readonly kind: 'refuse'; readonly message: string };

export function redirectBack(
  redirectUri: string,
  issuer: string,
  state: string | undefined,
  params: Record<string, string>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (state !== undefined) url.searchParams.set('state', state);
  url.searchParams.set('iss', issuer);
  return url.toString();
}

export async function checkAuthorize(
  db: Client,
  params: URLSearchParams,
  issuer: string,
  resource: string,
): Promise<AuthorizeCheck> {
  // A parameter given twice could be read one way here and another by the client.
  for (const key of new Set(params.keys())) {
    if (params.getAll(key).length > 1) {
      return { kind: 'refuse', message: `The request repeats ${key.slice(0, 40)}.` };
    }
  }
  const client = await loadClient(db, params.get('client_id') ?? '');
  if (!client) {
    return {
      kind: 'refuse',
      message:
        'This app is not registered here. Remove the connection in the app and add it again.',
    };
  }
  const redirectUri = params.get('redirect_uri') ?? '';
  if (!redirectMatches(client.redirectUris, redirectUri)) {
    return { kind: 'refuse', message: 'The address this app wants to return to is not allowed.' };
  }

  const state = params.get('state') ?? undefined;
  const fail = (error: string, description: string): AuthorizeCheck => ({
    kind: 'redirect',
    to: redirectBack(redirectUri, issuer, state, { error, error_description: description }),
  });

  if (params.get('response_type') !== 'code') {
    return fail('unsupported_response_type', 'response_type must be code');
  }
  const challenge = params.get('code_challenge') ?? '';
  if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return fail('invalid_request', 'PKCE with S256 is required');
  }
  const asked = params.get('resource');
  if (asked !== null && asked !== resource) {
    return fail('invalid_target', `the only resource here is ${resource}`);
  }
  const wanted = (params.get('scope') ?? '').split(/\s+/).filter(Boolean);
  const scopes = wanted.length === 0 ? SCOPES : SCOPES.filter((scope) => wanted.includes(scope));
  if (scopes.length === 0) return fail('invalid_scope', `scopes are ${SCOPES.join(' ')}`);

  return {
    kind: 'ok',
    request: { client, redirectUri, state, scope: scopes.join(' '), challenge, resource },
  };
}

/** Records the approval and returns the code that stands for it. */
export async function issueCode(
  db: Client,
  actor: RequestActor,
  request: AuthorizeRequest,
): Promise<{ code: string; grantId: string }> {
  const grantId = newId('mcpGrant');
  const code = `${CODE_PREFIX}${mintSessionToken()}`;
  const stamp = now();
  await db.batch([
    // Long enough past expiry that a replayed token is still recognised.
    { sql: 'DELETE FROM mcp_oauth_tokens WHERE expires_at < ?', args: [iso(-7 * 86_400)] },
    {
      sql: `INSERT INTO mcp_oauth_grants
              (id, client_id, user_id, workspace_id, redirect_host, resource, scope, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        grantId,
        request.client.id,
        actor.userId,
        actor.workspaceId,
        new URL(request.redirectUri).host,
        request.resource,
        request.scope,
        stamp,
      ],
    },
    {
      sql: `INSERT INTO mcp_oauth_tokens
              (token_hash, grant_id, kind, redirect_uri, code_challenge, created_at, expires_at)
            VALUES (?, ?, 'code', ?, ?, ?, ?)`,
      args: [
        await hashToken(code),
        grantId,
        request.redirectUri,
        request.challenge,
        stamp,
        iso(CODE_TTL),
      ],
    },
  ]);
  return { code, grantId };
}

// ------------------------------------------------------------------ tokens

interface TokenRow {
  readonly grant_id: string;
  readonly kind: string;
  readonly redirect_uri: string | null;
  readonly code_challenge: string | null;
  readonly expires_at: string;
  readonly used_at: string | null;
  readonly client_id: string;
  readonly user_id: string;
  readonly workspace_id: string;
  readonly resource: string;
  readonly scope: string;
  readonly revoked_at: string | null;
}

async function loadToken(db: Client, token: string): Promise<TokenRow | undefined> {
  return queryOne<TokenRow>(
    db,
    `SELECT t.grant_id, t.kind, t.redirect_uri, t.code_challenge, t.expires_at, t.used_at,
            g.client_id, g.user_id, g.workspace_id, g.resource, g.scope, g.revoked_at
       FROM mcp_oauth_tokens t JOIN mcp_oauth_grants g ON g.id = t.grant_id
      WHERE t.token_hash = ?`,
    [await hashToken(token)],
  );
}

export async function revokeGrant(db: Client, grantId: string): Promise<void> {
  await db.execute({
    sql: 'UPDATE mcp_oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
    args: [now(), grantId],
  });
}

/** Marks a one-use token spent. False when somebody else already had. */
async function spend(db: Client, token: string): Promise<boolean> {
  const result = await db.execute({
    sql: 'UPDATE mcp_oauth_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL',
    args: [now(), await hashToken(token)],
  });
  return result.rowsAffected === 1;
}

/** The person can still sign in, is verified, and still belongs to the workspace. */
async function liveActor(
  db: Client,
  row: Pick<TokenRow, 'user_id' | 'workspace_id'>,
): Promise<RequestActor | undefined> {
  const user = await queryOne<{ status: string }>(db, 'SELECT status FROM users WHERE id = ?', [
    row.user_id,
  ]);
  if (user?.status !== 'active' || !(await isEmailVerified(db, row.user_id))) return undefined;
  const membership = await membershipForWorkspace(db, row.user_id, row.workspace_id);
  return membership && { ...membership, userId: row.user_id, credential: 'oauth' };
}

export async function exchangeToken(db: Client, form: URLSearchParams) {
  const grantType = form.get('grant_type');
  const kind =
    grantType === 'authorization_code'
      ? 'code'
      : grantType === 'refresh_token'
        ? 'refresh'
        : undefined;
  if (!kind) {
    throw new OAuthError('unsupported_grant_type', 'use authorization_code or refresh_token');
  }
  const clientId = form.get('client_id') ?? '';
  if (!(await loadClient(db, clientId))) {
    throw new OAuthError('invalid_client', 'unknown client_id', 401);
  }

  const invalid = new OAuthError('invalid_grant', 'the code or refresh token is not valid');
  const presented = form.get(kind === 'code' ? 'code' : 'refresh_token') ?? '';
  const row = await loadToken(db, presented);
  if (!row || row.kind !== kind || row.client_id !== clientId || row.revoked_at) throw invalid;
  if (row.used_at) {
    await revokeGrant(db, row.grant_id);
    throw invalid;
  }
  if (row.expires_at <= now()) throw invalid;

  const resource = form.get('resource');
  if (resource !== null && resource !== row.resource) {
    throw new OAuthError('invalid_target', `this grant is for ${row.resource}`);
  }
  if (kind === 'code') {
    const verifier = form.get('code_verifier') ?? '';
    if (
      form.get('redirect_uri') !== row.redirect_uri ||
      !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
      createHash('sha256').update(verifier).digest('base64url') !== row.code_challenge
    ) {
      throw invalid;
    }
  } else {
    const wanted = (form.get('scope') ?? '').split(/\s+/).filter(Boolean);
    const held = row.scope.split(' ');
    if (wanted.some((scope) => !held.includes(scope))) {
      throw new OAuthError('invalid_scope', 'a refresh cannot add scopes');
    }
  }
  if (!(await liveActor(db, row))) throw invalid;

  if (!(await spend(db, presented))) {
    await revokeGrant(db, row.grant_id);
    throw invalid;
  }

  const access = `${ACCESS_PREFIX}${mintSessionToken()}`;
  const refresh = `${REFRESH_PREFIX}${mintSessionToken()}`;
  const stamp = now();
  const insert = `INSERT INTO mcp_oauth_tokens (token_hash, grant_id, kind, created_at, expires_at)
                  VALUES (?, ?, ?, ?, ?)`;
  await db.batch([
    {
      sql: insert,
      args: [await hashToken(access), row.grant_id, 'access', stamp, iso(ACCESS_TTL)],
    },
    {
      sql: insert,
      args: [await hashToken(refresh), row.grant_id, 'refresh', stamp, iso(REFRESH_TTL)],
    },
  ]);
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL,
    refresh_token: refresh,
    scope: row.scope,
  };
}

/** RFC 7009: either token ends the connection, and the answer never says which. */
export async function revokeToken(db: Client, token: string): Promise<void> {
  const row = await loadToken(db, token);
  if (row && row.kind !== 'code') await revokeGrant(db, row.grant_id);
}

export interface McpSession {
  readonly actor: RequestActor;
  readonly grantId: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
}

/** Who an access token stands for at `resource`, or undefined. */
export async function sessionFromToken(
  db: Client,
  token: string,
  resource: string,
): Promise<McpSession | undefined> {
  if (!token.startsWith(ACCESS_PREFIX)) return undefined;
  const row = await loadToken(db, token);
  if (!row || row.kind !== 'access' || row.revoked_at || row.expires_at <= now()) return undefined;
  if (row.resource !== resource) return undefined;
  const actor = await liveActor(db, row);
  if (!actor) return undefined;
  await db.execute({
    sql: 'UPDATE mcp_oauth_grants SET last_used_at = ? WHERE id = ?',
    args: [now(), row.grant_id],
  });
  return { actor, grantId: row.grant_id, clientId: row.client_id, scopes: row.scope.split(' ') };
}

// ------------------------------------------------------------- connections

export interface Connection {
  readonly id: string;
  readonly name: string;
  readonly redirect_host: string;
  readonly workspace: string;
  readonly scope: string;
  readonly created_at: string;
  readonly last_used_at: string | null;
}

/** Live connections of one person: not revoked, and still able to refresh. */
export async function listConnections(db: Client, userId: string): Promise<Connection[]> {
  return queryAll<Connection>(
    db,
    `SELECT g.id, c.name, g.redirect_host, w.name AS workspace, g.scope, g.created_at,
            g.last_used_at
       FROM mcp_oauth_grants g
       JOIN mcp_oauth_clients c ON c.id = g.client_id
       JOIN workspaces w ON w.id = g.workspace_id
      WHERE g.user_id = ? AND g.revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM mcp_oauth_tokens t
                     WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.used_at IS NULL
                       AND t.expires_at > ?)
      ORDER BY g.created_at DESC`,
    [userId, now()],
  );
}

export async function disconnect(db: Client, userId: string, grantId: string): Promise<boolean> {
  const result = await db.execute({
    sql: `UPDATE mcp_oauth_grants SET revoked_at = ?
           WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
    args: [now(), grantId, userId],
  });
  return result.rowsAffected === 1;
}
