/**
 * Putting an approved message on the wire (PRD §16, §27).
 *
 * Autopilot was the first thing that could send outreach, and for a while it
 * was the only one — which left the product's *default* path dead. A campaign
 * on `draft_and_approve` produced a card, a human read the evidence, pressed
 * Approve, and got told to go and send it themselves. The two paths disagreed
 * about something they had no business disagreeing about: whether the product
 * could put an email on the wire at all.
 *
 * So the mechanics live here, once, and both callers use them. Autopilot keeps
 * its own loop, cap and retry policy; the API keeps its own policy re-check and
 * approval record. What they share is everything between "this send is allowed"
 * and "the graph knows it happened":
 *
 *   - which address to use, and whether it belongs to a person or an inbox,
 *   - the subject when the composer did not write one,
 *   - the bookkeeping a completed send implies — the action, the interaction,
 *     the recommendation, the funnel row and the audit trail, which are five
 *     writes that are wrong to do four of.
 *
 * Nothing here decides whether a send is permitted. That is the policy engine's
 * job, and both callers have already asked it by the time they get here.
 */

import { newId, replySubject, type ProspectStatus } from '@outreachgraph/domain';
import { now, queryOne, type Client } from '@outreachgraph/db';
import {
  listUnsubscribeHeaders,
  mailerErrorCode,
  monthlyOutreachRetryAt,
  SmtpMailer,
  type Mailer,
} from '@outreachgraph/email';
import { recordStatus } from './stages';
import { issueOpenPixel, trackLinksInBody } from './engagement';
import { issueUnsubscribeToken, suppressAddress, unsubscribeUrl } from './unsubscribe';
import { assignSender, markSenderError, noteSendFailure } from './sender-pool';
import { emitEvent } from './events';
import { emitWebhookEvent } from './webhooks';
import { nonBuyerDeskSql, ownDomains, refuseRecipient } from './recipient-guard';
import { addressCounts } from './address-usage';
import { evaluateAddressLimits } from '@outreachgraph/policy';

export interface EmailRecipient {
  readonly address: string;
  /** True when this is a company inbox, not the person's own address. */
  readonly shared: boolean;
}

/**
 * The best address for this person.
 *
 * Their own if the site published one. Otherwise the company's shared inbox,
 * flagged as shared so nothing downstream pretends a named human is reading
 * it. Neither means no send rather than a guess — inventing
 * `firstname@company.com` is how a sending domain gets burned.
 */
export function pickEmailRecipient(row: {
  readonly person_email: string | null;
  readonly company_contact_email: string | null;
}): EmailRecipient | undefined {
  if (row.person_email) return { address: row.person_email, shared: false };
  if (row.company_contact_email) return { address: row.company_contact_email, shared: true };
  return undefined;
}

/**
 * Whether a campaign has said it writes to people, never to a company inbox.
 *
 * Stored in `budget_json` as `allowSharedInbox: 0` by a workflow whose
 * verify step keeps shared inboxes out. Absent means allowed, which is how
 * every campaign behaved before the flag. The workflow's own sweep only
 * skipped people already searched, so the rest went to `info@` anyway: 62 of
 * the Engineering Contracts campaign's first 64 sends (2026-10-27).
 */
export function sharedInboxRefused(budget: Record<string, unknown>): boolean {
  return budget.allowSharedInbox === 0;
}

export const SHARED_INBOX_REFUSED =
  'only a shared company inbox, and this campaign writes to people (held until a personal address is found)';

export function parseBudget(value: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * The person's own address, as autopilot reads it: published on a page they
 * control first, then one imported or found for them (`person_emails`, where
 * `find_email` promotes a server-confirmed address), never one that failed
 * verification. Expects the person as `p` and the workspace as `?`.
 *
 * The approval route and the held-send job read only the first table, so an
 * address `find_email` had confirmed reached autopilot and nothing else, and
 * an approved card for that person failed "no address published".
 */
export const PERSON_EMAIL_SQL = `COALESCE(
              (SELECT si.handle FROM social_identities si
                WHERE si.person_id = p.id AND si.network = 'email'
                  AND si.handle IS NOT NULL AND trim(si.handle) <> ''
                  AND NOT ${nonBuyerDeskSql('si.handle')}
                  AND NOT EXISTS (SELECT 1 FROM email_verifications ev
                    WHERE ev.address = lower(trim(si.handle)) AND ev.status = 'invalid')
                ORDER BY si.confidence DESC LIMIT 1),
              (SELECT pe.address FROM person_emails pe
                WHERE pe.person_id = p.id AND pe.workspace_id = a.workspace_id
                  AND NOT (pe.source = 'pattern' AND pe.verified = 0)
                  AND NOT ${nonBuyerDeskSql('pe.address')}
                  AND NOT EXISTS (SELECT 1 FROM email_verifications ev
                    WHERE ev.address = lower(trim(pe.address)) AND ev.status = 'invalid')
                ORDER BY pe.created_at LIMIT 1))`;

/**
 * Whether an email card has what a send needs: words, and somewhere to send
 * them. Asked before approving, because approving is the instruction to send
 * and an approval with neither only records a failure (2026-10-26: 37 cards
 * approved with no draft and no address became 37 dead actions).
 */
export async function emailCardReadiness(
  db: Client,
  workspaceId: string,
  recommendationId: string,
): Promise<{
  readonly hasDraft: boolean;
  readonly recipient: EmailRecipient | undefined;
  /** Why the address we would use is one this card may not be sent to. */
  readonly refused?: string;
}> {
  const row = await queryOne<{
    draft_body: string | null;
    person_email: string | null;
    company_contact_email: string | null;
    budget_json: string | null;
  }>(
    db,
    `SELECT d.body AS draft_body, co.contact_email AS company_contact_email,
            c.budget_json,
            ${PERSON_EMAIL_SQL.replace('a.workspace_id', 'r.workspace_id')} AS person_email
       FROM recommendations r
       JOIN people p ON p.id = r.person_id
       LEFT JOIN campaigns c ON c.id = r.campaign_id
       LEFT JOIN drafts d ON d.recommendation_id = r.id
       LEFT JOIN companies co ON co.id = p.current_company_id
      WHERE r.id = ? AND r.workspace_id = ?`,
    [recommendationId, workspaceId],
  );
  const recipient = row ? pickEmailRecipient(row) : undefined;
  const refused = !recipient
    ? undefined
    : recipient.shared && sharedInboxRefused(parseBudget(row?.budget_json))
      ? SHARED_INBOX_REFUSED
      : refuseRecipient(recipient.address, new Set());
  return {
    hasDraft: Boolean(row?.draft_body?.trim()),
    recipient,
    ...(refused ? { refused } : {}),
  };
}

/** A subject the composer did not supply. Kept plain and specific. */
export function defaultEmailSubject(companyName: string | null | undefined): string {
  return companyName ? `Quick question about ${companyName}` : 'Quick question';
}

export interface OutreachSettings {
  readonly autopilot_daily_cap: number;
  readonly reply_to_email: string | null;
  /** Whether links in outbound bodies are rewritten to tracked ones. */
  readonly track_links: boolean;
  /** Origin tracked links point at. NULL falls back to the service's APP_URL. */
  readonly tracking_origin: string | null;
  /** Whether outbound mail carries an HTML part with an open pixel. */
  readonly track_opens: boolean;
}

export async function loadOutreachSettings(
  db: Client,
  workspaceId: string,
): Promise<OutreachSettings> {
  const row = await queryOne<{
    autopilot_daily_cap: number;
    reply_to_email: string | null;
    track_links: number | null;
    tracking_origin: string | null;
    track_opens: number | null;
  }>(
    db,
    `SELECT autopilot_daily_cap, reply_to_email, track_links, tracking_origin, track_opens
       FROM workspace_settings WHERE workspace_id = ?`,
    [workspaceId],
  );

  // Defaults match the migration, so a workspace with no settings row behaves
  // exactly like one that has accepted the defaults.
  return {
    autopilot_daily_cap: row?.autopilot_daily_cap ?? 25,
    reply_to_email: row?.reply_to_email ?? null,
    track_links: (row?.track_links ?? 0) === 1,
    tracking_origin: row?.tracking_origin ?? null,
    track_opens: (row?.track_opens ?? 0) === 1,
  };
}

export interface OutgoingEmailInput {
  readonly workspaceId: string;
  readonly personId: string;
  readonly campaignId: string;
  readonly actionId: string;
  /** The approved wording, already through every gate. */
  readonly body: string;
  /** The address the message is going to, for the opt-out token. */
  readonly recipient: string;
  readonly settings: OutreachSettings;
  /** The service's own origin, used when the workspace has not set one. */
  readonly appUrl?: string | undefined;
  /**
   * The sending mailbox, offered as the `mailto:` half of List-Unsubscribe.
   * An unsubscribe mailed there is read back over IMAP and suppressed.
   */
  readonly unsubscribeMailto?: string | undefined;
}

export interface OutgoingEmail {
  readonly text: string;
  /** Present only when open tracking is on and a pixel could be issued. */
  readonly html?: string;
  readonly headers?: Record<string, string>;
  readonly trackedLinks: number;
  readonly openTracked: boolean;
}

/**
 * Everything between the approved body and what goes on the wire.
 *
 * Link tracking, the opt-out and the open pixel, in that order and in one
 * place. Autopilot used to build its own message and skipped the opt-out
 * entirely — every autopilot send went out with no unsubscribe link and no
 * `List-Unsubscribe` header, which is the one thing CAN-SPAM and Gmail's bulk
 * sender rules both insist on. Two send paths with two copies of this logic
 * had already drifted once; there is now one copy.
 *
 * Runs after the §14.2 gates, so what the checks read and what the reviewer
 * signed off on is `body`; only link destinations, the footer and the HTML
 * twin differ on the wire.
 */
export async function prepareOutgoingEmail(
  db: Client,
  input: OutgoingEmailInput,
): Promise<OutgoingEmail> {
  const { settings } = input;
  const origin = settings.tracking_origin ?? input.appUrl ?? undefined;

  const outgoing =
    settings.track_links && origin
      ? await trackLinksInBody(db, {
          workspaceId: input.workspaceId,
          personId: input.personId,
          campaignId: input.campaignId,
          actionId: input.actionId,
          body: input.body,
          origin,
        })
      : { body: input.body, tracked: 0 };

  // Opt-out. Issued per message so a click can be traced to the mail that
  // prompted it, and skipped only when we have no origin to point it at — a
  // link to nowhere is worse than the header being absent, because a client
  // will render the button and it will fail.
  const optOutUrl = origin
    ? unsubscribeUrl(
        origin,
        await issueUnsubscribeToken(db, {
          workspaceId: input.workspaceId,
          personId: input.personId,
          campaignId: input.campaignId,
          contactAddress: input.recipient,
        }),
      )
    : undefined;

  // Both the header and a line a human can see. The header is what providers
  // and mail clients read; the visible line is what someone reading on a
  // phone actually finds, and CAN-SPAM asks for the second one.
  const text = optOutUrl
    ? `${outgoing.body}\n\n--\nDon't want these? Unsubscribe: ${optOutUrl}`
    : outgoing.body;

  // RFC 8058 one-click needs an https URL; the email queue refuses marketing
  // mail without one. A plain-http origin (local development) keeps the old
  // header so the message shape is the same, and the queue refuses the send.
  const headers = optOutUrl
    ? /^https:\/\//i.test(optOutUrl)
      ? listUnsubscribeHeaders(optOutUrl, input.unsubscribeMailto)
      : {
          'List-Unsubscribe': `<${optOutUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        }
    : undefined;

  const pixel =
    settings.track_opens && origin
      ? await issueOpenPixel(db, {
          workspaceId: input.workspaceId,
          personId: input.personId,
          campaignId: input.campaignId,
          actionId: input.actionId,
          origin,
        })
      : undefined;

  return {
    text,
    ...(pixel ? { html: htmlTwin(text, pixel) } : {}),
    ...(headers ? { headers } : {}),
    trackedLinks: outgoing.tracked,
    openTracked: pixel !== undefined,
  };
}

/**
 * The HTML half of a tracked message: the plain text, escaped, plus one image.
 *
 * No template, no styling, no logo. The message is meant to read as though a
 * person typed it, and the HTML part is what most clients display once it
 * exists — so it has to look like the plain text did, not like a newsletter.
 */
export function htmlTwin(text: string, pixelUrl: string): string {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((block) => `<p>${linkify(escapeHtml(block)).replace(/\n/g, '<br>')}</p>`)
    .join('\n');

  const pixel = `<img src="${escapeHtml(pixelUrl)}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">`;

  return `<!doctype html><html><body>\n${paragraphs}\n${pixel}\n</body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Makes URLs in already-escaped text clickable.
 *
 * Plain-text clients linkify on their own; an HTML part is taken literally, so
 * without this every link in a tracked message would stop working the moment
 * the recipient's client preferred the HTML half. Trailing sentence
 * punctuation is left outside the link, as a reader would expect.
 */
function linkify(escaped: string): string {
  return escaped.replace(/https?:\/\/[^\s<]+/g, (match) => {
    const url = match.replace(/[.,;:!?)\]]+$/, '');
    const rest = match.slice(url.length);
    return `<a href="${url}">${url}</a>${rest}`;
  });
}

export interface SentEmailRecord {
  readonly workspaceId: string;
  readonly campaignId: string;
  readonly personId: string;
  readonly actionId: string;
  readonly recommendationId: string;
  readonly to: string;
  readonly sharedInbox: boolean;
  readonly body: string;
  readonly externalId?: string | undefined;
  readonly actor: AuditActor;
  readonly policyVersion?: string;
  readonly at?: string;
  /**
   * This send answers a message they wrote.
   *
   * An answer is not a new touch: it must not drag a prospect who replied
   * back to `contacted`/`executed` in the funnel, which is what the cold-send
   * bookkeeping below would otherwise do to the one row a human most wants to
   * see move forward.
   */
  readonly answering?: boolean;
}

/**
 * Everything a completed send implies, in one place.
 *
 * These writes are what makes a sent message visible to the rest of the
 * product: the funnel counts it, the approval queue stops offering it, and the
 * next policy check sees it as an action against the rate limit. Doing some of
 * them is worse than doing none — a message that went out but left the
 * recommendation pending gets sent again on the next tick.
 */
export async function recordEmailSent(db: Client, record: SentEmailRecord): Promise<void> {
  const at = record.at ?? now();

  await db.execute({
    sql: `UPDATE actions SET status = 'completed', external_id = ?, executed_at = ?
           WHERE id = ?`,
    args: [record.externalId ?? null, at, record.actionId],
  });

  // `contact_address` is the mailbox this actually reached, which is not
  // always a fact about the person: with no personal address it is their
  // company's shared inbox. The rate limits count this column, so a send that
  // does not write it is a send the next policy check cannot see.
  await db.execute({
    sql: `INSERT INTO interactions (id, workspace_id, person_id, campaign_id, action_id,
          network, direction, state, body, contact_address, shared_inbox, occurred_at, recorded_at)
          VALUES (?, ?, ?, ?, ?, 'email', 'outbound', ?, ?, ?, ?, ?, ?)`,
    args: [
      newId('interaction'),
      record.workspaceId,
      record.personId,
      record.campaignId,
      record.actionId,
      record.answering ? 'answered' : 'contacted',
      record.body,
      record.to.trim().toLowerCase(),
      record.sharedInbox ? 1 : 0,
      at,
      at,
    ],
  });

  await db.execute({
    sql: `UPDATE recommendations SET status = 'executed' WHERE id = ?`,
    args: [record.recommendationId],
  });

  if (record.answering) {
    await db.execute({
      sql: `UPDATE campaign_people SET last_actioned_at = ? WHERE campaign_id = ? AND person_id = ?`,
      args: [at, record.campaignId, record.personId],
    });
  } else {
    await db.execute({
      sql: `UPDATE campaign_people SET interaction_state = 'contacted', last_actioned_at = ?
             WHERE campaign_id = ? AND person_id = ?`,
      args: [at, record.campaignId, record.personId],
    });

    await recordStatus(db, {
      workspaceId: record.workspaceId,
      campaignId: record.campaignId,
      personId: record.personId,
      status: 'executed' satisfies ProspectStatus,
      reason: `${record.actor.actorId} emailed ${record.to}`,
      at,
    });
  }

  await auditAction(db, record.workspaceId, record.actionId, record.actor, {
    eventType: 'action.executed',
    detail: {
      mode: 'email',
      to: record.to,
      sharedInbox: record.sharedInbox,
      ...(record.answering ? { answering: true } : {}),
      ...(record.policyVersion ? { policyVersion: record.policyVersion } : {}),
    },
  });

  await emitWebhookEvent(db, record.workspaceId, 'action.sent', {
    actionId: record.actionId,
    recommendationId: record.recommendationId,
    personId: record.personId,
    campaignId: record.campaignId,
    network: 'email',
    to: record.to,
    sharedInbox: record.sharedInbox,
    sentAt: at,
  });
}

/**
 * A send that the provider rejected.
 *
 * The action carries the reason and the recommendation is left where it was,
 * so a rate limit or a blip is retried rather than silently costing a lead.
 */
export async function recordEmailFailure(
  db: Client,
  input: {
    readonly workspaceId: string;
    readonly actionId: string;
    readonly to: string;
    readonly error: string;
    readonly actor: AuditActor;
  },
): Promise<void> {
  const detail = input.error.slice(0, 500);

  await db.execute({
    sql: `UPDATE actions SET status = 'failed', error = ? WHERE id = ?`,
    args: [detail, input.actionId],
  });

  await auditAction(db, input.workspaceId, input.actionId, input.actor, {
    eventType: 'action.send_failed',
    detail: { to: input.to, error: detail },
  });
}

export interface AuditActor {
  readonly actorKind: 'system' | 'user';
  readonly actorId: string;
}

export const AUTOPILOT_ACTOR: AuditActor = { actorKind: 'system', actorId: 'autopilot' };

export async function auditAction(
  db: Client,
  workspaceId: string,
  actionId: string,
  actor: AuditActor,
  entry: { eventType: string; detail: Record<string, unknown> },
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO audit_events (id, workspace_id, actor_kind, actor_id, event_type,
          entity_kind, entity_id, detail_json, occurred_at)
          VALUES (?, ?, ?, ?, ?, 'action', ?, ?, ?)`,
    args: [
      newId('auditEvent'),
      workspaceId,
      actor.actorKind,
      actor.actorId,
      entry.eventType,
      actionId,
      JSON.stringify(entry.detail),
      now(),
    ],
  });
}

/**
 * The stable identity of one outreach step: the same prospect, the same
 * recommendation (cold message, follow-up or answer), the same workspace.
 *
 * The email queue sends a key at most once and replays its receipt after
 * that, so a retried tick, a crash between send and bookkeeping, or a second
 * approval of the same card can never mail the person twice.
 */
export function outreachIdempotencyKey(
  workspaceId: string,
  personId: string,
  recommendationId: string,
): string {
  return `outreach:${workspaceId}:${personId}:${recommendationId}`;
}

/** The mailbox a mailer sends as, for the List-Unsubscribe mailto. */
export function mailboxOf(mailer: Mailer): string | undefined {
  return mailer instanceof SmtpMailer ? mailer.fromEmail : undefined;
}

export type SendFailureKind = 'paused' | 'suppressed' | 'deferred' | 'auth' | 'bounce' | 'other';

/**
 * What a refused send means for the prospect and the mailbox.
 *
 *   - `SENDER_PAUSED`: the provider blocked the mailbox. It is stopped
 *     (`error`, with the reason shown on the Mailboxes page) and this
 *     prospect's sequence stops with it: their next step waits on that
 *     mailbox and never moves to the other one (`continuity_blocked`).
 *   - `RECIPIENT_SUPPRESSED`: an unsubscribe, bounce or complaint is on file
 *     in the queue. The person is suppressed here too, which skips their
 *     pending and approved steps.
 *   - `QUOTA_EXHAUSTED`: a budget (mailbox, tenant, recipient domain) is spent
 *     for today. Not the mailbox's fault; nothing is marked.
 *
 * Anything else is read the old way: a refused login stops the mailbox, a
 * refused recipient counts as a bounce against it.
 */
export async function handleSendFailure(
  db: Client,
  input: {
    readonly workspaceId: string;
    readonly personId: string;
    readonly campaignId?: string | undefined;
    readonly accountId?: string | undefined;
    readonly address: string;
    readonly error: unknown;
  },
): Promise<SendFailureKind> {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  const code = mailerErrorCode(input.error);

  if (code === 'SENDER_PAUSED') {
    if (input.accountId) {
      await markSenderError(
        db,
        input.accountId,
        `paused by the email queue after a provider block: ${message}. Fix the mailbox with the provider, then resume it; nothing is moved to another mailbox meanwhile.`,
      );
    }
    await emitEvent(db, {
      workspaceId: input.workspaceId,
      ...(input.campaignId ? { campaignId: input.campaignId } : {}),
      personId: input.personId,
      phase: 'send',
      level: 'error',
      message: `Blocked: the provider stopped the sending mailbox, so this sequence is stopped (it will not switch mailboxes)`,
      detail: { code, blocker: true, error: message.slice(0, 500) },
    });
    return 'paused';
  }

  if (code === 'RECIPIENT_SUPPRESSED') {
    await suppressAddress(db, {
      workspaceId: input.workspaceId,
      personId: input.personId,
      address: input.address,
      source: 'queue_suppressed',
    });
    await emitEvent(db, {
      workspaceId: input.workspaceId,
      ...(input.campaignId ? { campaignId: input.campaignId } : {}),
      personId: input.personId,
      phase: 'send',
      level: 'warn',
      message: `Stopped: ${input.address} is suppressed (unsubscribed, bounced or complained)`,
      detail: { code, blocker: true },
    });
    return 'suppressed';
  }

  if (code === 'QUOTA_EXHAUSTED' || code === 'PENDING') return 'deferred';

  if (input.accountId) {
    return noteSendFailure(db, {
      workspaceId: input.workspaceId,
      accountId: input.accountId,
      message,
    });
  }
  return 'other';
}

export interface DeliverEmailDeps {
  readonly db: Client;
  readonly mailer: Mailer;
  /** Reply-to override. Falls back to the workspace's configured address. */
  readonly replyTo?: string | undefined;
  /**
   * Origin tracked links resolve from, when the workspace has opted in.
   *
   * Absent means no tracking, whatever the setting says — a rewritten link
   * with no origin to point at would send the prospect nowhere, and a dead
   * link in an outbound message is worse than an unmeasured one.
   */
  readonly appUrl?: string | undefined;
  /**
   * The pool mailbox `mailer` belongs to, when it is one.
   *
   * Recorded on the action before the send, so the next message to this
   * person leaves from the same mailbox and today's count for it is right
   * even if this send fails halfway. A rejection is also read for what it
   * says about the mailbox: a refused login stops it, a refused recipient is
   * a bounce against it. Absent for the platform sender.
   */
  readonly senderAccountId?: string | undefined;
}

export interface DeliverEmailInput {
  readonly workspaceId: string;
  readonly actionId: string;
  readonly actor: AuditActor;
  readonly policyVersion?: string;
  /**
   * Re-check the address's weekly limit and cooldown before sending. Set by
   * the held-send job: approval ignores pacing by design, so three colleagues
   * approved together behind one `info@` were three held sends, and each
   * went out on its own (2026-10-27). Their address gate was never asked.
   */
  readonly checkAddressLimits?: boolean;
}

export type DeliverEmailResult =
  | {
      readonly sent: true;
      readonly to: string;
      readonly sharedInbox: boolean;
      readonly subject: string;
      readonly externalId?: string | undefined;
    }
  | {
      readonly sent: false;
      readonly reason: string;
      /** Set when the send is allowed later, not refused: try again then. */
      readonly retryAt?: string;
    };

interface DeliverableAction {
  readonly action_id: string;
  readonly action_status: string;
  readonly action_body: string | null;
  readonly network: string;
  readonly kind: string;
  readonly person_id: string;
  readonly recommendation_id: string;
  readonly campaign_id: string;
  readonly display_name: string;
  readonly draft_subject: string | null;
  readonly draft_body: string | null;
  readonly company_name: string | null;
  readonly company_contact_email: string | null;
  readonly person_email: string | null;
  readonly reply_to_interaction_id: string | null;
  readonly budget_json: string | null;
}

/** The inbound message a reply answers, and what threading it needs. */
interface AnsweredMessage {
  readonly contact_address: string | null;
  readonly shared_inbox: number;
  readonly external_id: string | null;
  readonly subject: string | null;
  readonly references_header: string | null;
}

/**
 * Sends the message an approved action carries.
 *
 * Returns rather than throws for the cases that are answers rather than
 * faults — no address published, nothing drafted, already sent. Each one is a
 * fact the reviewer needs to read, and turning them all into a 500 would tell
 * them only that "it failed". A provider rejection is recorded on the action
 * and returned the same way, so the caller can report it and the row stays
 * retryable.
 */
/**
 * An approved email whose only route is one this campaign refuses, for now.
 * Not a failure: the card goes back to pending, where `find_email` can still
 * give the person an address and the next approval sends to it.
 */
async function backToQueue(
  db: Client,
  input: DeliverEmailInput,
  recommendationId: string,
  reason: string,
): Promise<DeliverEmailResult> {
  await db.execute({
    sql: `UPDATE actions SET status = 'cancelled', error = ? WHERE id = ? AND status = 'queued'`,
    args: [reason, input.actionId],
  });
  await db.execute({
    sql: `UPDATE recommendations SET status = 'pending' WHERE id = ? AND status = 'approved'`,
    args: [recommendationId],
  });
  await auditAction(db, input.workspaceId, input.actionId, input.actor, {
    eventType: 'action.send_withdrawn',
    detail: { reason },
  });
  return { sent: false, reason };
}

/**
 * An approved email that can never go out as it stands: no message, no
 * address, or an address we refuse. The action is failed with the reason
 * rather than left `queued`, where it read as pending forever and nothing was
 * ever going to send it.
 */
async function unsendable(
  db: Client,
  input: DeliverEmailInput,
  reason: string,
): Promise<DeliverEmailResult> {
  await db.execute({
    sql: `UPDATE actions SET status = 'failed', error = ? WHERE id = ? AND status = 'queued'`,
    args: [reason, input.actionId],
  });
  await auditAction(db, input.workspaceId, input.actionId, input.actor, {
    eventType: 'action.send_failed',
    detail: { error: reason },
  });
  return { sent: false, reason };
}

export async function deliverEmailAction(
  deps: DeliverEmailDeps,
  input: DeliverEmailInput,
): Promise<DeliverEmailResult> {
  const { db } = deps;

  const row = await queryOne<DeliverableAction>(
    db,
    `SELECT a.id AS action_id, a.status AS action_status, a.body AS action_body,
            a.network, a.kind, a.person_id, a.recommendation_id,
            r.campaign_id, r.reply_to_interaction_id, c.budget_json,
            p.display_name,
            d.subject AS draft_subject, d.body AS draft_body,
            co.name AS company_name, co.contact_email AS company_contact_email,
            ${PERSON_EMAIL_SQL} AS person_email
       FROM actions a
       JOIN recommendations r ON r.id = a.recommendation_id
       JOIN people p ON p.id = a.person_id
       LEFT JOIN campaigns c ON c.id = r.campaign_id
       LEFT JOIN drafts d ON d.recommendation_id = a.recommendation_id
       LEFT JOIN companies co ON co.id = p.current_company_id
      WHERE a.id = ? AND a.workspace_id = ?`,
    [input.actionId, input.workspaceId],
  );

  if (!row) return { sent: false, reason: 'action not found' };
  if (row.network !== 'email') return { sent: false, reason: 'this action is not an email' };
  if (row.action_status === 'completed') return { sent: false, reason: 'already sent' };

  // The action body is the approved wording — the edit the reviewer made, if
  // they made one. Falling back to the draft covers an action recorded before
  // a draft existed.
  const body = (row.action_body ?? row.draft_body ?? '').trim();
  if (!body) return unsendable(db, input, 'there is no message to send');

  // An answer goes back to the mailbox that wrote, in the same thread. The
  // address is theirs by definition — they used it — and it may not be the
  // one we would pick for a cold message: a prospect we reached at a shared
  // inbox who answers from their own address should be answered there.
  const answered = row.reply_to_interaction_id
    ? await queryOne<AnsweredMessage>(
        db,
        `SELECT contact_address, shared_inbox, external_id, subject, references_header
           FROM interactions WHERE id = ? AND workspace_id = ?`,
        [row.reply_to_interaction_id, input.workspaceId],
      )
    : undefined;

  const recipient = answered?.contact_address
    ? { address: answered.contact_address, shared: answered.shared_inbox === 1 }
    : pickEmailRecipient(row);
  if (!recipient) {
    return unsendable(db, input, 'no address published for this person or their company');
  }

  // Cold messages only: an answer goes to whoever wrote, whatever the address.
  if (!answered) {
    const refused = refuseRecipient(recipient.address, await ownDomains(db, input.workspaceId));
    if (refused) return unsendable(db, input, refused);

    const budget = parseBudget(row.budget_json);
    if (recipient.shared && sharedInboxRefused(budget)) {
      return backToQueue(db, input, row.recommendation_id, SHARED_INBOX_REFUSED);
    }

    if (input.checkAddressLimits) {
      const at = new Date();
      const usage = await addressCounts(
        db,
        input.workspaceId,
        recipient.address.trim().toLowerCase(),
        at,
      );
      const breaches = evaluateAddressLimits({
        actionsThisWeek: usage.thisWeek,
        maxPerWeek:
          typeof budget.maxActionsPerAddressPerWeek === 'number'
            ? budget.maxActionsPerAddressPerWeek
            : 1,
        shared: recipient.shared,
        ...(usage.hoursSinceLast !== undefined ? { hoursSinceLast: usage.hoursSinceLast } : {}),
        ...(typeof budget.minHoursBetweenActions === 'number'
          ? { cooldownHours: budget.minHoursBetweenActions }
          : {}),
      });
      const breach = breaches[breaches.length - 1];
      if (breach) {
        // The weekly window has no fixed end from here; a day is a cheap
        // re-check, and the cooldown says exactly when it clears.
        const hours = Math.max(1, breach.clearsInHours ?? 24);
        return {
          sent: false,
          reason: breach.reason,
          retryAt: new Date(at.getTime() + hours * 3_600_000).toISOString(),
        };
      }
    }
  }

  const settings = await loadOutreachSettings(db, input.workspaceId);
  const replyTo = deps.replyTo ?? settings.reply_to_email ?? undefined;
  const subject =
    row.draft_subject?.trim() ||
    (answered ? replySubject(answered.subject) : defaultEmailSubject(row.company_name));

  // RFC 5322 threading: In-Reply-To names the message answered, References
  // carries the chain. Without them a client files the answer as a new
  // conversation, and the prospect has to go looking for what they asked.
  const threading: Record<string, string> = answered?.external_id
    ? {
        'In-Reply-To': answered.external_id,
        References: [answered.references_header, answered.external_id]
          .filter((part): part is string => Boolean(part?.trim()))
          .join(' '),
      }
    : {};

  // Link tracking, the opt-out and the pixel happen here and nowhere earlier:
  // `body` has already passed the §14.2 grounding gates, and rewriting before
  // them would mean the checks ran against words we do not send.
  const outgoing = await prepareOutgoingEmail(db, {
    workspaceId: input.workspaceId,
    personId: row.person_id,
    campaignId: row.campaign_id,
    actionId: row.action_id,
    body,
    recipient: recipient.address,
    settings,
    appUrl: deps.appUrl,
    unsubscribeMailto: mailboxOf(deps.mailer),
  });

  // Threading headers for a reply sit beside the opt-out headers, never
  // instead of them: an answer to somebody is still a message they can stop.
  const allHeaders = { ...(outgoing.headers ?? {}), ...threading };
  const headers = Object.keys(allHeaders).length > 0 ? allHeaders : undefined;

  if (deps.senderAccountId) await assignSender(db, row.action_id, deps.senderAccountId);

  try {
    const result = await deps.mailer.send({
      to: recipient.address,
      subject,
      text: outgoing.text,
      ...(outgoing.html ? { html: outgoing.html } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(headers ? { headers } : {}),
      idempotencyKey: outreachIdempotencyKey(
        input.workspaceId,
        row.person_id,
        row.recommendation_id,
      ),
      kind: 'marketing',
      tenantId: input.workspaceId,
    });

    await recordEmailSent(db, {
      workspaceId: input.workspaceId,
      campaignId: row.campaign_id,
      personId: row.person_id,
      actionId: row.action_id,
      recommendationId: row.recommendation_id,
      to: recipient.address,
      sharedInbox: recipient.shared,
      // The approved wording, not the rewritten one. `tracked_links` already
      // records where each link was pointed, and a reviewer reading back what
      // was sent wants the sentence they signed off on rather than a body full
      // of opaque redirect tokens.
      body,
      externalId: result.id,
      actor: input.actor,
      ...(input.policyVersion ? { policyVersion: input.policyVersion } : {}),
      ...(answered ? { answering: true } : {}),
    });

    return {
      sent: true,
      to: recipient.address,
      sharedInbox: recipient.shared,
      subject,
      externalId: result.id,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const monthlyRetry = monthlyOutreachRetryAt(error);
    if (monthlyRetry) return { sent: false, reason: message, retryAt: monthlyRetry };

    await recordEmailFailure(db, {
      workspaceId: input.workspaceId,
      actionId: row.action_id,
      to: recipient.address,
      error: message,
      actor: input.actor,
    });

    const kind = await handleSendFailure(db, {
      workspaceId: input.workspaceId,
      personId: row.person_id,
      campaignId: row.campaign_id,
      accountId: deps.senderAccountId,
      address: recipient.address,
      error,
    });

    return {
      sent: false,
      reason: message.slice(0, 500),
      // A spent budget or a still-pending queue job is worth another look
      // later; the same key replays the receipt if it did go out.
      ...(kind === 'deferred' ? { retryAt: new Date(Date.now() + 60 * 60_000).toISOString() } : {}),
    };
  }
}
