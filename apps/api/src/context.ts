/**
 * Request context and workspace scoping.
 *
 * Every data-touching route resolves a workspace first. Row-level isolation is
 * enforced by always filtering on `workspace_id` in the repository layer, so a
 * missing scope is a 401 rather than a query that quietly spans tenants
 * (PRD §34).
 */

import type { Client } from '@outreachgraph/db';

export interface RequestActor {
  readonly userId: string;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly role: 'owner' | 'admin' | 'member' | 'viewer';
  /**
   * What the caller presented. Absent means a session, which is what every
   * caller was before API keys existed. A key may do what its owner may do,
   * except mint more keys — that stays with the person who signs in.
   * `oauth` is a chat app somebody connected at `/mcp`; see `refuseUnattended`.
   */
  readonly credential?: 'session' | 'api_key' | 'service' | 'device' | 'oauth';
}

export interface AppEnv {
  Variables: {
    db: Client;
    actor: RequestActor;
    requestId: string;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static notFound(what: string): ApiError {
    return new ApiError(404, 'not_found', `${what} not found`);
  }

  static badRequest(message: string, details?: unknown): ApiError {
    return new ApiError(400, 'bad_request', message, details);
  }

  static unauthorized(message = 'authentication required'): ApiError {
    return new ApiError(401, 'unauthorized', message);
  }

  static forbidden(message: string): ApiError {
    return new ApiError(403, 'forbidden', message);
  }

  /**
   * A policy denial. 409 rather than 403: the request is well-formed and the
   * caller is authorised — the action is simply not permitted right now, and
   * the reason is actionable.
   */
  static policyDenied(reason: string, details?: unknown): ApiError {
    return new ApiError(409, 'policy_denied', reason, details);
  }

  /** The resource is in the wrong state for this request ("publish it first"). */
  static conflict(message: string): ApiError {
    return new ApiError(409, 'conflict', message);
  }
}

/** Roles permitted to approve outbound actions. */
export function canApprove(actor: RequestActor): boolean {
  return actor.role === 'owner' || actor.role === 'admin' || actor.role === 'member';
}

/**
 * Stops a connected chat app from switching off a check a person makes.
 *
 * ChatGPT and claude.ai read strangers' replies out of the inbox and then act,
 * so a message can try to talk them into something. Approving one message is
 * bounded by the policy engine; turning on unattended sending is not one
 * message, so that stays with the person in the web app.
 */
export function refuseUnattended(actor: RequestActor, what: string): void {
  if (actor.credential !== 'oauth') return;
  throw ApiError.forbidden(
    `${what} is not available to a connected chat app. Do it in the OutreachGraph web app`,
  );
}
