/**
 * Unattended sending (PRD §7.6 `trusted_automation`, §16, §27).
 *
 * Everything upstream of this already worked: a URL became a company, people,
 * signals, a score, a recommendation and a drafted message. Then it stopped,
 * because the only way a message could leave the product was a human copying
 * it into their own mail client. `POST /actions/:id/execute` did not send
 * anything — it recorded that a send had happened elsewhere.
 *
 * This is the unattended executor. It is no longer the only way outreach
 * reaches the wire: approving a card in the queue now sends too, through the
 * same `outreach-email` mechanics, because a product that drafts a message and
 * then tells a human to go and paste it somewhere has not finished the job.
 * What is still unique here is the *lack* of a human — and that is what these
 * two rules exist for:
 *
 *   - **Policy is re-checked here, from live state.** The decision stored on
 *     the recommendation is a snapshot from generation time and is never
 *     trusted. Suppression, deletion, rate limits and identity confidence are
 *     all re-read; a campaign switched off autopilot ten seconds ago does not
 *     send.
 *   - **Autopilot is opt-in per campaign and gated per capability.** The
 *     policy engine only skips approval for `trusted_automation` *and* a
 *     capability the matrix marks `official_api` or `customer_managed`. Email
 *     is customer-managed. Nothing else currently qualifies, which is why this
 *     sends email and nothing else.
 *
 * A failed send is recorded on the action and the recommendation is left where
 * it was, so the next tick retries rather than silently dropping a lead.
 */

import { LOCKED_MESSAGE, type SecretVault } from '@outreachgraph/secrets';
import { INTERNAL_ACTION_KINDS, newId, type ActionKind, type Network } from '@outreachgraph/domain';
import { now, queryAll, queryOne, type Client } from '@outreachgraph/db';
import { evaluateAddressLimits, evaluatePolicy, isExecutable } from '@outreachgraph/policy';
import type { Mailer } from '@outreachgraph/email';
import { draftForRecommendation, type TextModel } from '@outreachgraph/ai';
import { mailerForSend, mailerForWorkspace } from './email-account';
import { workspaceLocked } from './workspace-keys';
import { monthlyOutreachRetryAt, SmtpMailer, type SmtpCredentials } from '@outreachgraph/email';
import { emitEvent } from './events';
import {
  defaultEmailSubject,
  loadOutreachSettings,
  pickEmailRecipient,
  SHARED_INBOX_REFUSED,
  sharedInboxRefused,
  prepareOutgoingEmail,
  recordEmailFailure,
  handleSendFailure,
  mailboxOf,
  outreachIdempotencyKey,
  recordEmailSent,
  AUTOPILOT_ACTOR,
} from './outreach-email';
import { budgetStatus } from './metering';
import { holdReason } from './lead-screen';
import { ownDomains, refuseRecipient } from './recipient-guard';
import { addressCounts, type AddressUsage } from './address-usage';

export { addressCounts, type AddressUsage };

import {
  catchAllAllowed,
  classifyPersona,
  EXPANSION_GAP_DAYS,
  formatRate,
  inBusinessHours,
  nextBusinessOpening,
  orderForExpansion,
  recipientTimezone,
} from '@outreachgraph/domain';
import { companyHeldBy, describeCompanyHold, type CompanyBusy } from './account-expansion';
import type { VerifierDeps } from '@outreachgraph/providers';
import {
  applyCampaignBounceGate,
  resumeCampaign,
  verifyAddress,
  type CampaignBounceState,
} from './list-quality';

export interface AutopilotDeps {
  readonly db: Client;
  /**
   * The platform sender, used by any workspace that has not connected its own
   * mailbox. Omit it and a workspace without a mailbox sends nothing — the
   * queue still runs and still reports why.
   */
  readonly mailer?: Mailer;
  /**
   * Unlocks a workspace's stored SMTP password. Without it, connected
   * mailboxes are unreadable and every workspace falls back to `mailer`.
   */
  readonly encryptionKey?: SecretVault | undefined;
  /**
   * Origin tracked links resolve from, for workspaces that opted in.
   *
   * Absent means links are sent untouched however the setting is configured.
   * Autopilot sends unattended, so a rewritten link pointing at an origin that
   * does not serve `/t/:token` would break every message in a run before
   * anyone noticed.
   */
  readonly appUrl?: string | undefined;
  /** Reply-to for outbound mail. Falls back to the workspace owner. */
  readonly replyTo?: string;
  /**
   * Writes a message for a recommendation that has none.
   *
   * Drafting happens once, when the recommendation is created, and nothing
   * ever retried it — so a composer that was briefly unavailable, or a run
   * that hit a grounding check, left the lead permanently undraftable. The
   * send sweep then found it every tick, logged "no drafted message" and moved
   * on: one prospect in production accumulated 98 identical warnings while
   * nothing tried to fix the thing being warned about.
   *
   * Omit it to keep the old behaviour of reporting and skipping.
   */
  readonly model?: TextModel;
  readonly now?: Date;
  /**
   * How addresses are checked before their first message and every 90 days
   * after (MX, then an SMTP RCPT probe where port 25 allows). Omit it and only
   * verdicts already cached are enforced — a known bounce still never sends.
   */
  readonly verifier?: VerifierDeps | undefined;
  /** Fresh checks one run may make; the rest wait for the next tick. */
  readonly maxVerificationsPerRun?: number;
  /**
   * Send cold messages only Monday-Friday 08:00-17:00 in the recipient's
   * inferred timezone. The worker turns this on; tests leave it off so they
   * do not depend on the hour they run at.
   */
  readonly businessHours?: boolean;
  /** Where holds are remembered between runs. Defaults to the process-wide one. */
  readonly holdLedger?: HoldLedger;
}

export interface SentOutreach {
  readonly workspaceId: string;
  readonly campaignId: string;
  readonly personId: string;
  readonly personName: string;
  readonly recommendationId: string;
  readonly actionId: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly companyName?: string;
  /** True when the address is a shared company inbox rather than the person's. */
  readonly toSharedInbox: boolean;
}

export interface SkippedOutreach {
  readonly recommendationId: string;
  readonly personName: string;
  readonly reason: string;
}

export interface AutopilotResult {
  readonly sent: readonly SentOutreach[];
  readonly skipped: readonly SkippedOutreach[];
  readonly failed: number;
  /** True when nothing ran because the workspace's keys are locked. */
  readonly locked?: boolean;
}

interface Candidate {
  readonly recommendation_id: string;
  readonly campaign_id: string;
  readonly person_id: string;
  readonly action: string;
  readonly network: string;
  readonly approval_mode: string;
  readonly budget_json: string;
  readonly display_name: string;
  readonly person_status: string;
  readonly believed_minor: number;
  readonly outreach_eligible: number;
  readonly identity_confidence: number;
  /** Lead screening's findings while they hold this person back; null otherwise. */
  readonly screen_findings: string | null;
  readonly min_outreach_confidence: number;
  readonly draft_id: string | null;
  readonly subject: string | null;
  readonly body: string | null;
  readonly checks_json: string | null;
  readonly company_name: string | null;
  readonly company_contact_email: string | null;
  readonly company_id: string | null;
  readonly person_title: string | null;
  readonly person_location: string | null;
  readonly company_location: string | null;
  readonly person_email: string | null;
  readonly failed_attempts: number;
}

/** Attempts before a recommendation is left alone for a human to look at. */
const MAX_SEND_ATTEMPTS = 3;

/**
 * How many pending cards one run will look at.
 *
 * This used to be `cap - today`, on the theory that a run can send at most
 * that many and so need not read more. It was wrong in the one situation that
 * matters: a queue where the top of the priority order cannot be sent. In
 * production 597 email cards were pending against a cap of 200, and the 194
 * highest-priority ones all resolved to a handful of shared company inboxes
 * already inside their weekly limit. Every tick read those 194, held every
 * one, and stopped — while 172 cards with a personal address sat just past the
 * window and were never looked at. Six messages a day out of a queue that
 * could have sent a hundred.
 *
 * So the window is now bounded by a ceiling that exists only to keep one run
 * finite, and the loop stops when the cap is spent rather than when the window
 * is. A held card costs an in-memory check, not a slot.
 */
const CANDIDATE_CEILING = 2000;

/**
 * Fresh address checks per run. Each is a DNS lookup and possibly an SMTP
 * session of up to eight seconds, and a tick runs every minute; a 600-lead
 * queue is verified in under half an hour without one tick stalling the rest.
 */
const DEFAULT_VERIFICATIONS_PER_RUN = 25;

/**
 * Why a card is currently held, remembered across runs.
 *
 * Autopilot runs every tick and a held card is held on every one of them, so
 * writing the reason each time produced 18,532 identical "held back" rows in
 * one day for 120 people — enough that reading the day's events timed out.
 * The reason is written when it is new or when it changes, and released when
 * the card is sent. Numbers are ignored when comparing, because "Only 9.85h
 * since this address was last contacted" and "Only 9.09h" are the same hold.
 *
 * The ledger also answers "what is holding the queue up" for the digest,
 * which is the question a queue that sends six a day most needs to answer.
 */
export class HoldLedger {
  private readonly held = new Map<string, Map<string, HoldEntry>>();

  /** Workspaces whose stored holds have been read into memory by this process. */
  private readonly loaded = new Set<string>();

  /** Records a hold. True when it is worth writing down — new, or changed. */
  observe(workspaceId: string, recommendationId: string, reason: string): boolean {
    const key = holdKey(reason);
    const entries = this.entriesFor(workspaceId);
    const previous = entries.get(recommendationId);
    entries.set(recommendationId, { reason, key });
    return previous?.key !== key;
  }

  /** Forgets a card that was sent, or otherwise stopped being held. True if it was held. */
  release(workspaceId: string, recommendationId: string): boolean {
    return this.held.get(workspaceId)?.delete(recommendationId) ?? false;
  }

  /**
   * Drops cards a completed run did not see — sent by hand, superseded,
   * expired. Only called after a full pass, so a run that stopped at the cap
   * does not forget the cards it never reached. Returns the ids it dropped.
   */
  retain(workspaceId: string, seen: ReadonlySet<string>): string[] {
    const entries = this.held.get(workspaceId);
    if (!entries) return [];
    const dropped: string[] = [];
    for (const id of [...entries.keys()]) {
      if (!seen.has(id)) {
        entries.delete(id);
        dropped.push(id);
      }
    }
    return dropped;
  }

  /**
   * Reads the stored holds for a workspace, once per process.
   *
   * The ledger used to live in memory alone, so every deploy forgot it and the
   * first tick after one wrote every held card again — 35,847 "Held back" rows
   * in two weeks, in bursts that matched the deploys to the minute. Stored
   * holds are loaded before the first run, and anything already in memory wins.
   */
  async load(db: Client, workspaceId: string): Promise<void> {
    if (this.loaded.has(workspaceId)) return;
    const rows = await queryAll<{ recommendation_id: string; reason: string; reason_key: string }>(
      db,
      'SELECT recommendation_id, reason, reason_key FROM autopilot_holds WHERE workspace_id = ?',
      [workspaceId],
    );
    const entries = this.entriesFor(workspaceId);
    for (const row of rows) {
      if (!entries.has(row.recommendation_id)) {
        entries.set(row.recommendation_id, { reason: row.reason, key: row.reason_key });
      }
    }
    this.loaded.add(workspaceId);
  }

  /** The holds in force, grouped by reason, largest group first. */
  summary(workspaceId: string): readonly HeldGroup[] {
    // Grouped by what the reader sees, not by the raw reason: two desks at
    // different addresses are one line, not "4 held: a desk" and "1 held: a desk".
    const groups = new Map<string, { label: string; count: number }>();

    for (const entry of this.held.get(workspaceId)?.values() ?? []) {
      const label = describeHold(entry.reason);
      const group = groups.get(label);
      if (group) group.count += 1;
      else groups.set(label, { label, count: 1 });
    }

    return [...groups.values()].sort((a, b) => b.count - a.count);
  }

  private entriesFor(workspaceId: string): Map<string, HoldEntry> {
    let entries = this.held.get(workspaceId);
    if (!entries) {
      entries = new Map();
      this.held.set(workspaceId, entries);
    }
    return entries;
  }
}

interface HoldEntry {
  readonly reason: string;
  readonly key: string;
}

export interface HeldGroup {
  /** The reason as a short noun phrase, the same for one card or a hundred. */
  readonly label: string;
  readonly count: number;
}

/** The process-wide ledger; one container, one replica, one worker loop. */
export const holdLedger = new HoldLedger();

/** What is holding a workspace's queue up right now. */
export function heldSummary(
  workspaceId: string,
  ledger: HoldLedger = holdLedger,
): readonly HeldGroup[] {
  return ledger.summary(workspaceId);
}

function holdKey(reason: string): string {
  return reason.replace(/\d+(?:\.\d+)?/g, '#');
}

/** Stores a new or changed hold, so the next process does not write it again. */
async function storeHold(
  db: Client,
  workspaceId: string,
  recommendationId: string,
  reason: string,
): Promise<void> {
  const stamp = now();
  await db.execute({
    sql: `INSERT INTO autopilot_holds
            (recommendation_id, workspace_id, reason_key, reason, held_since, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (recommendation_id) DO UPDATE
            SET reason_key = excluded.reason_key, reason = excluded.reason,
                updated_at = excluded.updated_at`,
    args: [recommendationId, workspaceId, holdKey(reason), reason, stamp, stamp],
  });
}

/** Forgets stored holds for cards that are no longer held. */
async function forgetHolds(db: Client, recommendationIds: readonly string[]): Promise<void> {
  for (let i = 0; i < recommendationIds.length; i += 200) {
    const chunk = recommendationIds.slice(i, i + 200);
    await db.execute({
      sql: `DELETE FROM autopilot_holds WHERE recommendation_id IN (${chunk.map(() => '?').join(', ')})`,
      args: chunk,
    });
  }
}

/**
 * The engine's refusal, reworded to follow a count.
 *
 * "This prospect shares a company inbox that has already had 2 message(s)
 * this week" is right for one card and wrong for a hundred and twenty. Unknown
 * reasons are passed through rather than dropped.
 */
export function describeHold(reason: string): string {
  if (/shares a company inbox/i.test(reason)) {
    return "the company inbox already had this week's messages";
  }
  if (/weekly limit for this address/i.test(reason)) {
    return "the address already had this week's messages";
  }
  if (/the cooldown is/i.test(reason)) return 'the address was written to within the cooldown';
  if (/weekly limit for this prospect/i.test(reason)) return 'already written to this week';
  if (/no address published/i.test(reason)) return 'no address to write to';
  if (/own products/i.test(reason)) return "the address is one of this workspace's own";
  if (/desk, not a buyer/i.test(reason)) return 'the address is a support or abuse desk';
  if (/outside business hours/i.test(reason)) return "waiting for the recipient's business hours";
  if (/no drafted message/i.test(reason)) return 'no message written yet';
  if (/quality checks/i.test(reason)) return 'the draft failed its quality checks';
  if (/giving up after/i.test(reason)) return 'sending failed repeatedly';
  if (/requires human approval/i.test(reason)) return 'waiting for your approval';
  if (/no mailbox is connected/i.test(reason)) return 'no mailbox connected';
  if (/every sending account has reached/i.test(reason)) {
    return "every mailbox had reached today's cap";
  }
  if (/talking to this person has reached/i.test(reason)) {
    return "the mailbox already talking to them had reached today's cap";
  }
  if (/talking to this person is paused/i.test(reason)) {
    return 'the mailbox already talking to them is paused';
  }
  if (/outside business hours/i.test(reason)) return "outside the recipient's business hours";
  if (/one contact per company/i.test(reason)) {
    return 'a colleague at the same company is mid-sequence';
  }
  if (/campaign paused/i.test(reason)) return 'the campaign bounced over 2% and is re-verifying';
  if (/failed verification/i.test(reason)) return 'the address failed verification';
  if (/accept-all/i.test(reason)) return 'an accept-all address, held while bounces are above 1%';
  if (/address to be verified|could not be checked/i.test(reason)) {
    return 'waiting for the address to be verified';
  }
  if (/budget/i.test(reason)) return "over the plan's monthly allowance";
  return reason;
}

/**
 * Sends everything due for one workspace.
 *
 * Ordered by priority so a daily cap spends itself on the best leads rather
 * than on whichever rows the planner happened to return first. A personal
 * address sorts ahead of a shared inbox at equal priority: the shared one is
 * the more likely to be held, and the cap is better spent on a message that
 * reaches the person it names.
 */
export async function runAutopilot(
  deps: AutopilotDeps,
  workspaceId: string,
): Promise<AutopilotResult> {
  const { db } = deps;
  const at = deps.now ?? new Date();
  const ledger = deps.holdLedger ?? holdLedger;

  const sent: SentOutreach[] = [];
  const skipped: SkippedOutreach[] = [];
  let failed = 0;

  // Sealed keys: a workspace whose credentials are locked pauses autopilot
  // entirely (no card is touched, nothing falls back to the platform sender)
  // until the owner unlocks. A restart locks every workspace.
  if (await workspaceLocked(db, deps.encryptionKey, workspaceId)) {
    return {
      sent,
      skipped: [{ recommendationId: '', personName: '(autopilot)', reason: LOCKED_MESSAGE }],
      failed,
      locked: true,
    };
  }

  const settings = await loadOutreachSettings(db, workspaceId);
  const cap = settings.autopilot_daily_cap;

  // The workspace's own mailbox when it has connected one, the platform sender
  // otherwise. Resolved once per run rather than per message so a workspace
  // with a hundred queued leads opens one SMTP connection, not a hundred.
  //
  // With a pool of mailboxes this answers only "can anything send at all",
  // which is the question the policy engine asks. Which mailbox sends each
  // message is decided per person below, by `mailerForSend`.
  const sender = await mailerForWorkspace(db, workspaceId, {
    encryptionKey: deps.encryptionKey,
    fallback: deps.mailer,
  });

  // One transport per mailbox per run, however many messages it carries.
  const transports = new Map<string, SmtpMailer>();
  const transportFor = (credentials: SmtpCredentials): SmtpMailer => {
    const key = `${credentials.host}:${credentials.port}:${credentials.username}`;
    let transport = transports.get(key);
    if (!transport) {
      transport = new SmtpMailer(credentials);
      transports.set(key, transport);
    }
    return transport;
  };

  await ledger.load(db, workspaceId);

  let today = await countActionsToday(db, workspaceId, at);
  if (today >= cap) {
    return { sent, skipped, failed };
  }

  // The address is the person's own when one is known — published on a page
  // they control, or given to us in an import they consented to — and the
  // employer's shared inbox otherwise. Imported addresses live in
  // `person_emails`, and until now this query only read `social_identities`,
  // so sixteen thousand consented mailboxes were invisible to the sender.
  const candidates = await queryAll<Candidate>(
    db,
    `SELECT * FROM (
     SELECT r.id AS recommendation_id, r.campaign_id, r.person_id, r.action, r.network,
            r.priority, r.created_at,
            c.approval_mode, c.budget_json,
            p.display_name, p.status AS person_status, p.believed_minor,
            p.outreach_eligible, p.identity_confidence,
            p.current_company_id AS company_id, p.current_title AS person_title,
            p.location AS person_location, co.location AS company_location,
            (SELECT ls.findings FROM lead_screens ls
              WHERE ls.workspace_id = r.workspace_id AND ls.person_id = p.id
                AND ls.allowed_at IS NULL) AS screen_findings,
            w.min_outreach_confidence,
            d.id AS draft_id, d.subject, d.body, d.checks_json,
            co.name AS company_name, co.contact_email AS company_contact_email,
            COALESCE(
              (SELECT si.handle FROM social_identities si
                WHERE si.person_id = p.id AND si.network = 'email'
                  AND si.handle IS NOT NULL AND trim(si.handle) <> ''
                  AND NOT EXISTS (SELECT 1 FROM email_verifications ev
                    WHERE ev.address = lower(trim(si.handle)) AND ev.status = 'invalid')
                ORDER BY si.confidence DESC LIMIT 1),
              (SELECT pe.address FROM person_emails pe
                WHERE pe.person_id = p.id AND pe.workspace_id = r.workspace_id
                  AND NOT (pe.source = 'pattern' AND pe.verified = 0)
                  AND NOT EXISTS (SELECT 1 FROM email_verifications ev
                    WHERE ev.address = lower(trim(pe.address)) AND ev.status = 'invalid')
                ORDER BY pe.created_at LIMIT 1)
            ) AS person_email,
            (SELECT COUNT(*) FROM actions a
              WHERE a.recommendation_id = r.id AND a.status = 'failed') AS failed_attempts
       FROM recommendations r
       JOIN campaigns c ON c.id = r.campaign_id
       JOIN people p ON p.id = r.person_id
       JOIN workspaces w ON w.id = r.workspace_id
       LEFT JOIN drafts d ON d.recommendation_id = r.id
       LEFT JOIN companies co ON co.id = p.current_company_id
      WHERE r.workspace_id = ?
        AND r.status = 'pending'
        AND c.approval_mode = 'trusted_automation'
        AND c.status != 'archived'
        AND r.action = 'send_email'
        AND r.network = 'email'
        AND p.status = 'active'
        -- An answer to someone who wrote back is never autopilot's to send.
        -- Reply cards are \`send_email\` too, and this sweep asks the engine
        -- nothing about open conversations, so without this a copilot draft
        -- on a trusted-automation campaign would leave on the next tick with
        -- nobody having read it. Unattended answers have their own gate
        -- (\`decideAutoReply\`) and their own sender (\`triage_reply\`).
        AND r.expected_goal != 'continue_conversation'
        AND r.reply_to_interaction_id IS NULL
     ) candidate
      -- Ordered from a subselect: Postgres accepts a select-list alias in ORDER
      -- BY only on its own, not inside an expression like \`(alias IS NULL)\`.
      ORDER BY priority DESC, (person_email IS NULL) ASC, created_at ASC
      LIMIT ?`,
    [workspaceId, CANDIDATE_CEILING],
  );

  // What each mailbox has already had, read once per address per run. A
  // hundred colleagues behind one `support@` cost one query and a hundred
  // comparisons, not a hundred queries — and after a send the entry is
  // updated in place so the next colleague sees the message that just left.
  const addressUsage = new Map<string, AddressUsage>();
  // Read once per pass: the workspace's own domains are never prospects.
  const own = await ownDomains(db, workspaceId);

  // Read once and refreshed after each send rather than once per candidate: a
  // workspace can cross its monthly allowance partway through a sweep, and only
  // a send can move it.
  let budgetState = await budgetStatus(db, workspaceId, at);

  const seen = new Set<string>();
  let completed = true;

  // List quality, per run: each campaign's bounce gate is read once, fresh
  // address checks are budgeted, and a paused campaign counts what it still
  // has waiting so a complete pass with nothing left can start it again.
  const campaignStates = new Map<string, CampaignBounceState>();
  const awaitingRecheck = new Map<string, number>();
  const droppedOnRecheck = new Map<string, number>();
  let verificationsLeft = deps.maxVerificationsPerRun ?? DEFAULT_VERIFICATIONS_PER_RUN;

  // Account expansion: one contact per company at a time, opened by the
  // budget holder and widened persona by persona. Each company's cards move
  // up behind its best one; the order between companies is untouched.
  const queue = orderForExpansion(
    candidates,
    (row) => row.company_id,
    (row) => classifyPersona(row.person_title),
  );
  const companyHolds = new Map<string, CompanyBusy | null>();
  // Each campaign's sends today, read once per campaign and kept current as
  // this run sends.
  const campaignToday = new Map<string, number>();

  for (const row of queue) {
    if (today >= cap) {
      completed = false;
      break;
    }
    seen.add(row.recommendation_id);

    // Skips are reported, not swallowed.
    //
    // "No address published for this person" and "still requires human
    // approval" are the two reasons a campaign sits at a stage looking broken,
    // and neither is an error anywhere else in the system — so if they are not
    // surfaced here they are not surfaced at all. The event is written when
    // the reason is new; the same hold on the next tick is remembered, not
    // repeated.
    const note = async (reason: string): Promise<void> => {
      skipped.push({
        recommendationId: row.recommendation_id,
        personName: row.display_name,
        reason,
      });

      if (!ledger.observe(workspaceId, row.recommendation_id, reason)) return;
      await storeHold(db, workspaceId, row.recommendation_id, reason);

      await emitEvent(db, {
        workspaceId,
        campaignId: row.campaign_id,
        personId: row.person_id,
        phase: 'send',
        level: 'warn',
        message: `Held back ${row.display_name}: ${reason}`,
        detail: { reason, recommendationId: row.recommendation_id },
      });
    };

    // Give up after enough failed attempts.
    //
    // A failed send leaves the recommendation pending so the next tick retries,
    // which is right for a rate limit or a blip and wrong for anything
    // permanent. An invalid API key produced three attempts per recommendation
    // within a minute of testing and would have produced thousands a day —
    // each one a row, and each one a request to a provider that has already
    // said no. The lead stays pending for a human rather than being deleted.
    if (row.failed_attempts >= MAX_SEND_ATTEMPTS) {
      await note(`giving up after ${row.failed_attempts} failed sends`);
      continue;
    }

    const recipient = pickEmailRecipient(row);
    if (!recipient) {
      await note('no address published for this person or their company');
      continue;
    }

    // Desks that only file tickets, and the workspace's own products.
    const refused = refuseRecipient(recipient.address, own);
    if (refused) {
      await note(refused);
      continue;
    }

    if (recipient.shared && sharedInboxRefused(safeJson(row.budget_json))) {
      await note(SHARED_INBOX_REFUSED);
      continue;
    }

    // Business hours where they are, inferred from their location, their
    // company's, then their mail domain. Costs no query, so it runs before
    // anything that does; a held card simply goes out on a later tick.
    if (deps.businessHours) {
      const { zone } = recipientTimezone({
        personLocation: row.person_location,
        companyLocation: row.company_location,
        address: recipient.address,
      });
      if (!inBusinessHours(at, zone)) {
        const opens = nextBusinessOpening(at, zone);
        await note(
          `outside business hours in ${zone}; sends after ${opens.toISOString().slice(0, 16)}Z`,
        );
        continue;
      }
    }

    // ------------------------------------------------------- list quality
    //
    // Verify before sending, under 2% bounce, accept-all kept apart. Checked
    // before the address limits because a paused campaign spends this pass
    // re-verifying its queue instead of sending, and a card whose address is
    // dead should say so rather than "already written to this week".
    let campaignState = campaignStates.get(row.campaign_id);
    if (!campaignState) {
      campaignState = await applyCampaignBounceGate(db, workspaceId, row.campaign_id, at);
      campaignStates.set(row.campaign_id, campaignState);
    }

    const verified = await verifyAddress(db, recipient.address, {
      verifier: deps.verifier,
      at,
      notBefore: campaignState.pausedAt,
      allowCheck: verificationsLeft > 0,
    });
    if (verified.kind === 'known' && verified.checked) verificationsLeft -= 1;

    if (campaignState.pausedAt) {
      if (verified.kind === 'pending') {
        awaitingRecheck.set(row.campaign_id, (awaitingRecheck.get(row.campaign_id) ?? 0) + 1);
      } else if (verified.verification.status === 'invalid') {
        droppedOnRecheck.set(row.campaign_id, (droppedOnRecheck.get(row.campaign_id) ?? 0) + 1);
      }
      await note(
        `campaign paused: ${formatRate(campaignState.rate)} of its messages bounced, ` +
          're-verifying its list before sending again',
      );
      continue;
    }

    if (verified.kind === 'pending') {
      await note(verified.reason);
      continue;
    }
    if (verified.verification.status === 'invalid') {
      await note(`the address failed verification (${verified.verification.reason ?? 'invalid'})`);
      continue;
    }
    if (verified.verification.status === 'catch_all' && !catchAllAllowed(campaignState.window)) {
      await note(
        `an accept-all address, held while this campaign's bounce rate ` +
          `(${formatRate(campaignState.rate)}) is above 1%`,
      );
      continue;
    }

    const budget = safeJson(row.budget_json);
    const cooldown =
      typeof budget.minHoursBetweenActions === 'number'
        ? { minHoursBetweenActions: budget.minHoursBetweenActions }
        : {};

    // ------------------------------------------------------ address gates
    //
    // Counted against the mailbox as well as the person, and checked first,
    // before anything that costs a query or a model call. This is the gate
    // that holds most of a real queue: a prospect with no personal address
    // falls back to their employer's shared inbox, so N colleagues are N
    // separate people, each comfortably inside its own weekly limit, while one
    // `support@` receives N messages. The engine grew these gates in #34 and
    // only the human approval route fed them until #48; they are the same
    // arithmetic the queue's badge uses, so what is shown as held is held.
    const address = recipient.address.trim().toLowerCase();
    let usage = addressUsage.get(address);
    if (!usage) {
      usage = await addressCounts(db, workspaceId, recipient.address, at);
      addressUsage.set(address, usage);
    }

    const breaches = evaluateAddressLimits({
      actionsThisWeek: usage.thisWeek,
      maxPerWeek: numberOr(budget.maxActionsPerAddressPerWeek, 1),
      shared: recipient.shared,
      ...(usage.hoursSinceLast !== undefined ? { hoursSinceLast: usage.hoursSinceLast } : {}),
      ...(typeof budget.minHoursBetweenActions === 'number'
        ? { cooldownHours: budget.minHoursBetweenActions }
        : {}),
    });

    // The engine reports the last breach when several fire; so does this.
    const breach = breaches[breaches.length - 1];
    if (breach) {
      await note(breach.reason);
      continue;
    }

    // ---------------------------------------------------------- company gate
    //
    // Never two contacts at one company at once. A colleague written to in
    // the last 21 days (or on an active cadence) who has not answered holds
    // the company; a send in this run holds it too, from the cache below.
    if (row.company_id) {
      let held = companyHolds.get(row.company_id);
      if (held === undefined) {
        held =
          (await companyHeldBy(db, {
            workspaceId,
            companyId: row.company_id,
            personId: row.person_id,
            at,
          })) ?? null;
        companyHolds.set(row.company_id, held);
      }
      if (held && held.personId !== row.person_id) {
        await note(describeCompanyHold(held, row.company_name));
        continue;
      }
    }

    // ------------------------------------------------------------- policy
    //
    // Re-evaluated from live rows, never from the stored snapshot.
    const counts = await actionCounts(db, workspaceId, row.person_id, at);
    let campaignSent = campaignToday.get(row.campaign_id);
    if (campaignSent === undefined) {
      campaignSent = await countCampaignActionsToday(db, workspaceId, row.campaign_id, at);
      campaignToday.set(row.campaign_id, campaignSent);
    }

    const decision = evaluatePolicy({
      network: row.network as Network,
      action: row.action as ActionKind,
      approvalMode: row.approval_mode as 'trusted_automation',
      hasConnectedAccount: sender !== undefined,
      personSuppressed: row.person_status === 'suppressed' || row.outreach_eligible === 0,
      ...(holdReason(row.screen_findings)
        ? { personScreenedOut: holdReason(row.screen_findings) }
        : {}),
      personBelievedMinor: row.believed_minor === 1,
      personDeleted: row.person_status === 'deleted',
      identityConfidence: row.identity_confidence,
      minIdentityConfidence: row.min_outreach_confidence,
      // The campaign's own sends against its own allowance; the workspace
      // ceiling is enforced by `today >= cap` at the top of the loop.
      actionsToday: campaignSent,
      maxActionsPerDay: Math.min(numberOr(budget.maxActionsPerDay, 50), cap),
      actionsToThisProspectThisWeek: counts.thisProspect,
      maxActionsPerProspectPerWeek: numberOr(budget.maxActionsPerProspectPerWeek, 1),
      // The cooldown the campaign configured, not only the engine default.
      ...cooldown,
      ...(counts.hoursSinceLast !== undefined
        ? { hoursSinceLastActionToProspect: counts.hoursSinceLast }
        : {}),
      // Already known to pass; supplied so the engine's answer is complete.
      actionsToThisAddressThisWeek: usage.thisWeek,
      maxActionsPerAddressPerWeek: numberOr(budget.maxActionsPerAddressPerWeek, 1),
      addressShared: recipient.shared,
      ...(usage.hoursSinceLast !== undefined
        ? { hoursSinceLastActionToAddress: usage.hoursSinceLast }
        : {}),
      budgetExhausted: budgetState.exhausted,
    });

    // `approved: false` is the whole point. Autopilot holds no approval, so
    // only a decision of plain `allow` gets through — `allow_with_approval`
    // means a human still has to look at it, and reaching here with that would
    // mean the capability matrix no longer marks email customer-managed.
    // Sending anyway would be exactly what the approval default prevents.
    if (!isExecutable(decision.decision, false)) {
      await note(
        decision.decision === 'allow_with_approval'
          ? 'this action still requires human approval'
          : decision.reason,
      );
      continue;
    }

    if (!sender) {
      await note('no mailbox is connected, so nothing can be sent');
      continue;
    }

    // -------------------------------------------------------------- draft
    //
    // Only now, once the card is known to be sendable. Drafting is a model
    // call, and writing a message for a card the address gate was about to
    // hold anyway paid for a hundred drafts a tick that went nowhere.
    //
    // A recommendation with no draft has nothing to send — but "the composer
    // declined to write one" and "nobody ever tried" are different states, and
    // until now they produced the same warning on every tick forever. Drafting
    // happened once, at creation; nothing retried it. One prospect in
    // production collected 98 identical "no drafted message" warnings while
    // nothing attempted the thing being warned about.
    let body = row.body;
    let checks = row.checks_json;

    if (!body || !body.trim()) {
      const written = deps.model
        ? await draftForRecommendation(db, deps.model, row.recommendation_id).catch(() => undefined)
        : undefined;

      const drafted = written?.ok
        ? await queryOne<{ body: string; checks_json: string | null }>(
            db,
            `SELECT body, checks_json FROM drafts WHERE recommendation_id = ?
          ORDER BY created_at DESC LIMIT 1`,
            [row.recommendation_id],
          )
        : undefined;

      if (!drafted?.body?.trim()) {
        // A composer that refuses to ground a claim is a legitimate outcome
        // and stays a no-send. Saying *why* is the difference between a queue
        // that looks broken and one visibly waiting for a human.
        await note(
          written && !written.ok
            ? `no drafted message (${written.reason ?? 'the composer declined'})`
            : 'no drafted message',
        );
        continue;
      }

      body = drafted.body;
      checks = drafted.checks_json;

      await emitEvent(db, {
        workspaceId,
        campaignId: row.campaign_id,
        personId: row.person_id,
        phase: 'draft',
        level: 'info',
        message: `Wrote the missing message for ${row.display_name}`,
        detail: { recommendationId: row.recommendation_id },
      });
    }

    // Narrowing for the compiler as much as for safety: every path above
    // either set a non-empty body or skipped this candidate.
    if (!body || !body.trim()) {
      await note('no drafted message');
      continue;
    }

    // The quality gates already ran when the draft was written. A draft that
    // failed one is never shown to a human, so it must never be sent by a
    // machine either.
    if (hasFailingCheck(checks)) {
      await note('the draft did not pass its quality checks');
      continue;
    }

    // ------------------------------------------------------------- mailbox
    //
    // Which mailbox in the pool: the one already talking to this person, else
    // the one with the most room today. A full pool holds the card for
    // tomorrow rather than failing it — the recommendation stays pending and
    // a later tick picks it up once the caps reset.
    const mailbox = await mailerForSend(db, workspaceId, {
      encryptionKey: deps.encryptionKey,
      fallback: deps.mailer,
      personId: row.person_id,
      at,
      mailerFor: transportFor,
    });

    if (mailbox.kind === 'deferred') {
      await note(mailbox.reason);
      // Nobody else can be sent to either, so there is no point reading on.
      if (
        mailbox.code === 'all_capped' ||
        mailbox.code === 'workspace_ceiling' ||
        mailbox.code === 'monthly_ceiling'
      ) {
        completed = false;
        break;
      }
      continue;
    }
    if (mailbox.kind === 'none') {
      await note('no mailbox is connected, so nothing can be sent');
      continue;
    }

    // --------------------------------------------------------------- send
    const actionId = newId('action');
    const stamp = now();
    const subject = row.subject?.trim() || defaultEmailSubject(row.company_name);

    // The mailbox is recorded with the action, before the send: it is what
    // keeps the next message to this person on the same mailbox, and what
    // today's count for that mailbox is read from.
    await db.execute({
      sql: `INSERT INTO actions (id, workspace_id, recommendation_id, person_id, kind, network,
            mode, status, body, created_at, sender_account_id)
            VALUES (?, ?, ?, ?, 'send_email', 'email', 'customer_managed', 'queued', ?, ?, ?)`,
      args: [
        actionId,
        workspaceId,
        row.recommendation_id,
        row.person_id,
        row.body,
        stamp,
        mailbox.accountId ?? null,
      ],
    });

    // The workspace's own reply-to wins over the platform default, because a
    // customer who connected their own mailbox meant replies to reach it.
    const replyTo = deps.replyTo ?? mailbox.replyTo ?? settings.reply_to_email ?? undefined;

    // The same builder as the approval path, so an autopilot send carries the
    // same opt-out, link tracking and pixel as one a human approved.
    const outgoing = await prepareOutgoingEmail(db, {
      workspaceId,
      personId: row.person_id,
      campaignId: row.campaign_id,
      actionId,
      body,
      recipient: recipient.address,
      settings,
      appUrl: deps.appUrl,
      unsubscribeMailto: mailboxOf(mailbox.mailer),
    });

    try {
      const result = await mailbox.mailer.send({
        to: recipient.address,
        subject,
        text: outgoing.text,
        ...(outgoing.html ? { html: outgoing.html } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(outgoing.headers ? { headers: outgoing.headers } : {}),
        // Same key as the approval path: the step is the recommendation, so
        // a card sent by autopilot and then approved by hand goes out once.
        idempotencyKey: outreachIdempotencyKey(workspaceId, row.person_id, row.recommendation_id),
        kind: 'marketing',
        tenantId: workspaceId,
      });

      await recordEmailSent(db, {
        workspaceId,
        campaignId: row.campaign_id,
        personId: row.person_id,
        actionId,
        recommendationId: row.recommendation_id,
        to: recipient.address,
        sharedInbox: recipient.shared,
        body,
        externalId: result.id,
        actor: AUTOPILOT_ACTOR,
        policyVersion: decision.policyVersion,
      });

      await emitEvent(db, {
        workspaceId,
        campaignId: row.campaign_id,
        personId: row.person_id,
        phase: 'send',
        level: 'success',
        message:
          `Emailed ${row.display_name}` +
          `${row.company_name ? ` at ${row.company_name}` : ''} — ${recipient.address}`,
        detail: {
          to: recipient.address,
          subject,
          sharedInbox: recipient.shared,
          via: mailbox.ownMailbox ? 'workspace' : 'platform',
          ...(mailbox.accountId ? { senderAccountId: mailbox.accountId } : {}),
        },
      });

      sent.push({
        workspaceId,
        campaignId: row.campaign_id,
        personId: row.person_id,
        personName: row.display_name,
        recommendationId: row.recommendation_id,
        actionId,
        to: recipient.address,
        subject,
        body,
        ...(row.company_name ? { companyName: row.company_name } : {}),
        toSharedInbox: recipient.shared,
      });

      today += 1;
      campaignToday.set(row.campaign_id, (campaignToday.get(row.campaign_id) ?? 0) + 1);
      if (ledger.release(workspaceId, row.recommendation_id)) {
        await forgetHolds(db, [row.recommendation_id]);
      }

      // This person now holds their company for the rest of the run.
      if (row.company_id) {
        companyHolds.set(row.company_id, {
          personId: row.person_id,
          name: row.display_name,
          persona: classifyPersona(row.person_title),
          until: new Date(at.getTime() + EXPANSION_GAP_DAYS * 86_400_000).toISOString(),
        });
      }

      // The mailbox just received one; colleagues behind it on this run must
      // see that without re-reading the table.
      addressUsage.set(address, { thisWeek: usage.thisWeek + 1, hoursSinceLast: 0 });
      budgetState = await budgetStatus(db, workspaceId, at);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (monthlyOutreachRetryAt(error)) {
        await db.execute({
          sql: `UPDATE actions SET status = 'cancelled', error = ? WHERE id = ?`,
          args: [message, actionId],
        });
        await note(message);
        completed = false;
        break;
      }
      failed += 1;

      // Left as `failed` with the reason attached, and the recommendation left
      // pending. A bounced domain or a rate-limited provider is worth another
      // attempt on a later tick; losing the lead over it is not.
      await recordEmailFailure(db, {
        workspaceId,
        actionId,
        to: recipient.address,
        error: message,
        actor: AUTOPILOT_ACTOR,
      });

      // What the rejection says about the mailbox and the prospect: a
      // provider block stops the mailbox and this prospect's sequence (never
      // a switch to another mailbox), a queue suppression suppresses the
      // person, a refused login stops the mailbox, a refused recipient counts
      // as a bounce against it.
      const refusal = await handleSendFailure(db, {
        workspaceId,
        personId: row.person_id,
        campaignId: row.campaign_id,
        accountId: mailbox.accountId,
        address: recipient.address,
        error,
      });

      // The most important line this whole system produces. A send that fails
      // silently is indistinguishable from one that never had a reason to
      // happen, and telling those apart used to require reading container logs.
      await emitEvent(db, {
        workspaceId,
        campaignId: row.campaign_id,
        personId: row.person_id,
        phase: 'send',
        level: 'error',
        message: `Could not email ${row.display_name}: ${message.slice(0, 200)}`,
        detail: {
          to: recipient.address,
          error: message.slice(0, 500),
          attempt: row.failed_attempts + 1,
          via: mailbox.ownMailbox ? 'workspace' : 'platform',
          refusal,
          ...(refusal === 'paused' || refusal === 'suppressed' ? { blocker: true } : {}),
        },
      });
    }
  }

  if (completed) {
    await forgetHolds(db, ledger.retain(workspaceId, seen));

    // A paused campaign whose whole queue was re-checked on a complete pass
    // starts again. An incomplete pass proves nothing about cards it never
    // reached, so it never resumes anything.
    for (const [campaignId, state] of campaignStates) {
      if (!state.pausedAt || (awaitingRecheck.get(campaignId) ?? 0) > 0) continue;
      await resumeCampaign(db, workspaceId, campaignId, at, droppedOnRecheck.get(campaignId) ?? 0);
    }
  }
  for (const transport of transports.values()) transport.close();
  if (sender?.mailer instanceof SmtpMailer) sender.mailer.close();

  return { sent, skipped, failed };
}

/** True when any recorded quality gate failed. Unparseable checks fail closed. */
function hasFailingCheck(checksJson: string | null): boolean {
  if (!checksJson) return false;

  let parsed: unknown;
  try {
    parsed = JSON.parse(checksJson);
  } catch {
    return true;
  }

  if (!Array.isArray(parsed)) return false;
  return parsed.some((check) => {
    if (!check || typeof check !== 'object') return false;
    const entry = check as { passed?: unknown; ok?: unknown };
    if (entry.passed === false) return true;
    return entry.ok === false;
  });
}

function dayStart(at: Date): string {
  return `${at.toISOString().slice(0, 10)}T00:00:00.000Z`;
}

/**
 * Actions the rate limits are about, and only those.
 *
 * The policy engine waives every rate limit for an internal action, so an
 * internal action must not consume one either. Counting them did both: a
 * research sweep over twenty thousand people put the workspace 200x over a
 * fifty-a-day outreach cap, and because this count gates the whole tick
 * (`today >= cap` returns before any candidate is read) autopilot stopped
 * sending anything at all.
 */
const COUNTABLE_KINDS = `kind NOT IN (${INTERNAL_ACTION_KINDS.map(() => '?').join(', ')})`;

export async function countActionsToday(
  db: Client,
  workspaceId: string,
  at: Date,
): Promise<number> {
  const row = await queryOne<{ n: number }>(
    db,
    // Hand-offs are exempt from the daily limit: a person paces those.
    //
    // Only what went out today, or is going out now. A queued action is
    // either waiting on a pacing hold (an approved email held until the
    // prospect's weekly limit clears, days from now) or an approval that
    // never sent; counting those spent today's limit on mail that was not
    // sent today. Production on 2026-10-26: 247 sent plus 749 queued read as
    // 996/1000, and every autopilot campaign in the workspace stopped.
    `SELECT COUNT(*) AS n FROM actions
      WHERE workspace_id = ? AND status IN ('completed', 'executing')
        AND COALESCE(executed_at, created_at) >= ?
        AND mode != 'manual' AND ${COUNTABLE_KINDS}`,
    [workspaceId, dayStart(at), ...INTERNAL_ACTION_KINDS],
  );
  return row?.n ?? 0;
}

/**
 * The same count as `countActionsToday`, for one campaign only.
 *
 * A campaign's `maxActionsPerDay` is that campaign's own allowance. Compared
 * against the whole workspace's count instead, every campaign capped below
 * the workspace's total stopped as soon as the others had sent that many:
 * a 200/day campaign in a workspace sending 300 sent nothing. The workspace
 * ceiling (`autopilot_daily_cap`) is still checked against the workspace.
 */
export async function countCampaignActionsToday(
  db: Client,
  workspaceId: string,
  campaignId: string,
  at: Date,
): Promise<number> {
  const row = await queryOne<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM actions
      WHERE workspace_id = ? AND status IN ('completed', 'executing')
        AND COALESCE(executed_at, created_at) >= ?
        AND mode != 'manual' AND ${COUNTABLE_KINDS}
        AND recommendation_id IN (SELECT id FROM recommendations WHERE campaign_id = ?)`,
    [workspaceId, dayStart(at), ...INTERNAL_ACTION_KINDS, campaignId],
  );
  return row?.n ?? 0;
}

export async function actionCounts(
  db: Client,
  workspaceId: string,
  personId: string,
  at: Date,
): Promise<{ thisProspect: number; hoursSinceLast?: number }> {
  const weekAgo = new Date(at.getTime() - 7 * 24 * 3_600_000).toISOString();

  const row = await queryOne<{ n: number; last_at: string | null }>(
    db,
    `SELECT COUNT(*) AS n, MAX(created_at) AS last_at FROM actions
      WHERE workspace_id = ? AND person_id = ? AND created_at >= ? AND status != 'failed'
        AND ${COUNTABLE_KINDS}`,
    [workspaceId, personId, weekAgo, ...INTERNAL_ACTION_KINDS],
  );

  const thisProspect = row?.n ?? 0;
  if (!row?.last_at) return { thisProspect };

  const stamp = Date.parse(row.last_at);
  if (Number.isNaN(stamp)) return { thisProspect };

  return { thisProspect, hoursSinceLast: (at.getTime() - stamp) / 3_600_000 };
}

function safeJson(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
