/**
 * Background jobs (PRD §1.1 principle 7).
 *
 * Enrichment, research, scoring and privacy work never runs inside a request.
 * Each job here is a pure-ish function of (database, payload) so it can be
 * driven by BullMQ in production and called directly in tests.
 */

import { newId, type Network, type SignalType } from '@outreachgraph/domain';
import { now, queryAll, queryOne, type Client } from '@outreachgraph/db';
import {
  scoreIcpFit,
  scoreIntent,
  scoreOpportunity,
  scoreReachability,
  scoreRelationship,
} from '@outreachgraph/scoring';
import type { DecayableSignal } from '@outreachgraph/signals';
import { engagementFor, relationshipInputFrom } from './engagement';

export const JOB_KINDS = [
  'enrich_person',
  'resolve_identities',
  'refresh_signals',
  'rescore_prospect',
  'expire_signals',
  'process_deletion',
  'poll_drop',
  /** Fetch one company URL, read it, and run everyone it names. */
  'crawl_site',
  /** Expand a keyword into real companies and queue a crawl for each. */
  'discover_domains',
  /**
   * Read one of the workspace's own sites into a product and start its search.
   *
   * Queued by the bulk product form, one per site: crawl, draft the offering,
   * buyer and voice, save them, then seed the product's campaign with its
   * market and queue `discover_domains` for it.
   */
  'bootstrap_product',
  /** Read nichedb.dev's open collections since a cursor, queue a crawl per new site, and queue itself again. */
  'discover_nichedb',
  /**
   * Find the rest of an imported contact from their address alone.
   *
   * One job per person rather than one per import, so seventeen thousand
   * lookups drain at the worker's pace instead of as one request that cannot
   * finish, and so a single failure costs one person.
   */
  'enrich_contact',
  /**
   * Re-decide people holding a card that predates their evidence.
   *
   * Needed because a recommendation is decided once and never revisited, and
   * evidence can now arrive after the person does — a backfill, or a later
   * crawl of a different page. Re-crawling does not cover it: the chain only
   * runs for people found on the page *this* time.
   */
  'regenerate_recommendations',
  /**
   * Build one person's OpenProfile.md from their public profiles.
   *
   * Queued by the social intake route for every person a client hands over,
   * one job per person so a profile page that times out costs one person and
   * not the batch. Reads the network's public API and the site the profile
   * links to, records what they corroborate, then re-decides the person.
   */
  'openprofile',
  /**
   * Post one approved X or LinkedIn action, at a human pace.
   *
   * Approving a hundred cards at once must not become a hundred posts in the
   * same second: that is the pattern both networks restrict accounts for. So
   * approval schedules these a few minutes apart, capped per day, and the
   * worker sends each when its time comes.
   */
  'deliver_social',
  /**
   * Send one approved email whose mailboxes were all at their daily cap.
   *
   * Approving an email sends it inline; this is only for the approvals that
   * found every mailbox in the pool full. The card stays approved and the
   * job runs when the caps reset, re-choosing a mailbox at that moment.
   */
  'deliver_email',
  /**
   * Find a sendable address for someone reachable only by hand.
   *
   * Queued when a card comes out `manual_only` for a person with nothing to
   * email, and by a sweep for people carded before that existed. Learns the
   * employer domain's address shape, checks MX (and RCPT where port 25 is
   * open), promotes a confident address, then re-decides the person.
   */
  'find_email',
  /**
   * Label one recorded reply and act on the label.
   *
   * Queued when a reply is recorded — by the mailbox poll or by a human saying
   * "they replied". Rules label it first and a model only labels what no rule
   * could; a rule-matched "take me off your list" suppresses; an interested,
   * question or referral reply gets a drafted answer, sent unattended only when
   * `decideAutoReply` says every condition held and otherwise left as a card.
   */
  'triage_reply',
  /**
   * POST one event to one customer webhook endpoint.
   *
   * One job per (endpoint, event) so a dead Zapier hook retries on its own
   * schedule without holding up the Slack channel beside it, and so the
   * queue's backoff is the retry policy rather than a second one in here.
   */
  'deliver_webhook',
  /**
   * Push one person and one note into a connected CRM (HubSpot, Pipedrive).
   *
   * Queued by the same event bus as webhooks, only for replies and approvals.
   */
  'sync_crm',
  /**
   * Read one saved job posting from its board and search for the people
   * behind it (`resolveJobPost`). Queued when a posting is added.
   */
  'resolve_job_post',
  /**
   * Audit one company's homepage with seo.rank and store the latest result in
   * `site_audits` (`runSiteAuditJob`). Queued when a company is first recorded.
   * Drained by its own runner beside the tick, never by the main serial drain,
   * so thousands of audits can never hold up a crawl or a send.
   */
  'seo_audit',
] as const;

export type JobKind = (typeof JOB_KINDS)[number];

export interface JobResult {
  readonly kind: JobKind;
  readonly ok: boolean;
  readonly detail: Record<string, unknown>;
}

/**
 * Recomputes every score for one prospect in one campaign (PRD §12).
 *
 * Reads the campaign's own filters and signal rules, so the same person can
 * legitimately rank differently in two campaigns.
 */
export async function rescoreProspect(
  db: Client,
  campaignId: string,
  personId: string,
): Promise<JobResult> {
  const campaign = await queryOne<{ workspace_id: string; score_weights_json: string | null }>(
    db,
    'SELECT workspace_id, score_weights_json FROM campaigns WHERE id = ?',
    [campaignId],
  );
  if (!campaign) return { kind: 'rescore_prospect', ok: false, detail: { reason: 'no_campaign' } };

  const person = await queryOne<{
    current_title: string | null;
    identity_confidence: number;
    current_company_id: string | null;
  }>(db, 'SELECT current_title, identity_confidence, current_company_id FROM people WHERE id = ?', [
    personId,
  ]);
  if (!person) return { kind: 'rescore_prospect', ok: false, detail: { reason: 'no_person' } };

  const company = person.current_company_id
    ? await queryOne<{ industry: string | null; employee_count: number | null }>(
        db,
        'SELECT industry, employee_count FROM companies WHERE id = ?',
        [person.current_company_id],
      )
    : undefined;

  const filterRow = await queryOne<{
    titles: string;
    seniorities: string;
    industries: string;
    countries: string;
    technologies: string;
    keywords: string;
    exclusions: string;
    funding_stages: string;
    employee_count_min: number | null;
    employee_count_max: number | null;
    hiring: number | null;
  }>(db, 'SELECT * FROM campaign_filters WHERE campaign_id = ?', [campaignId]);

  const filters = {
    titles: parseArray(filterRow?.titles),
    seniorities: parseArray(filterRow?.seniorities),
    industries: parseArray(filterRow?.industries),
    countries: parseArray(filterRow?.countries),
    technologies: parseArray(filterRow?.technologies),
    keywords: parseArray(filterRow?.keywords),
    exclusions: parseArray(filterRow?.exclusions),
    fundingStages: parseArray(filterRow?.funding_stages),
    ...(filterRow?.employee_count_min == null
      ? {}
      : { employeeCountMin: filterRow.employee_count_min }),
    ...(filterRow?.employee_count_max == null
      ? {}
      : { employeeCountMax: filterRow.employee_count_max }),
  };

  const signalRows = await queryAll<{
    signal_type: string;
    source_timestamp: string | null;
    observed_at: string;
    confidence: number;
    relevance: number;
    expires_at: string | null;
  }>(
    db,
    `SELECT signal_type, source_timestamp, observed_at, confidence, relevance, expires_at
       FROM signals WHERE person_id = ? AND workspace_id = ?`,
    [personId, campaign.workspace_id],
  );

  const signals: DecayableSignal[] = signalRows.map((row) => ({
    type: row.signal_type as SignalType,
    ...(row.source_timestamp ? { sourceTimestamp: row.source_timestamp } : {}),
    observedAt: row.observed_at,
    confidence: row.confidence,
    relevance: row.relevance,
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
  }));

  const ruleRows = await queryAll<{ signal_type: string; enabled: number; weight: number }>(
    db,
    'SELECT signal_type, enabled, weight FROM campaign_signal_rules WHERE campaign_id = ?',
    [campaignId],
  );

  const signalWeights: Partial<Record<SignalType, number>> = {};
  for (const rule of ruleRows) {
    signalWeights[rule.signal_type as SignalType] = rule.enabled === 1 ? rule.weight : 0;
  }

  const identityCount = await queryOne<{ n: number }>(
    db,
    'SELECT count(*) AS n FROM social_identities WHERE person_id = ?',
    [personId],
  );

  const icp = scoreIcpFit(
    {
      ...(person.current_title ? { title: person.current_title } : {}),
      ...(company?.industry ? { industry: company.industry } : {}),
      ...(company?.employee_count == null ? {} : { employeeCount: company.employee_count }),
    },
    filters,
  );

  const intent = scoreIntent({ signals, signalWeights });

  // What we have actually heard back from this person. Until this existed both
  // scores below were computed from constants: `relationship` was a literal 0
  // and `hasConnectedAccount` a literal false, so a prospect who replied and
  // one who has never been contacted ranked identically.
  const engagement = await engagementFor(db, campaign.workspace_id, personId);

  const reachability = scoreReachability({
    reachableNetworkCount: Number(identityCount?.n ?? 0),
    hasConnectedAccount: engagement.hasConnectedAccount,
    hasRespondedBefore: engagement.previouslyReplied,
    ...(signals.length > 0 ? { daysSinceLastActivity: freshestAgeDays(signals) } : {}),
  });

  const weights = campaign.score_weights_json
    ? (safeJson(campaign.score_weights_json) as never)
    : undefined;

  const opportunity = scoreOpportunity({
    icpFit: icp.score,
    intent: intent.score,
    reachability,
    relationship: scoreRelationship(relationshipInputFrom(engagement)),
    identity: Math.round(person.identity_confidence * 100),
    ...(weights ? { weights } : {}),
  });

  await db.execute({
    sql: `INSERT INTO scores (id, campaign_id, person_id, workspace_id, icp_fit,
          identity_confidence, intent, reachability, relationship, opportunity,
          weights_json, computed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(campaign_id, person_id) DO UPDATE SET
            icp_fit = excluded.icp_fit,
            identity_confidence = excluded.identity_confidence,
            intent = excluded.intent,
            reachability = excluded.reachability,
            relationship = excluded.relationship,
            opportunity = excluded.opportunity,
            weights_json = excluded.weights_json,
            computed_at = excluded.computed_at`,
    args: [
      newId('score'),
      campaignId,
      personId,
      campaign.workspace_id,
      opportunity.components.icpFit,
      opportunity.components.identity,
      opportunity.components.intent,
      opportunity.components.reachability,
      opportunity.components.relationship,
      opportunity.opportunity,
      JSON.stringify(opportunity.weights),
      now(),
    ],
  });

  return {
    kind: 'rescore_prospect',
    ok: true,
    detail: {
      opportunity: opportunity.opportunity,
      excluded: icp.excluded,
      signalsConsidered: intent.contributingCount,
    },
  };
}

/**
 * Marks decayed signals expired so they drop out of the working set
 * (PRD §11.3, §35).
 */
export async function expireSignals(db: Client, workspaceId: string): Promise<JobResult> {
  const cutoff = new Date(Date.now() - 90 * 86_400_000).toISOString();

  const result = await db.execute({
    sql: `UPDATE signals SET expires_at = ?
           WHERE workspace_id = ?
             AND expires_at IS NULL
             AND COALESCE(source_timestamp, observed_at) < ?`,
    args: [now(), workspaceId, cutoff],
  });

  return {
    kind: 'expire_signals',
    ok: true,
    detail: { expired: Number(result.rowsAffected ?? 0) },
  };
}

/**
 * Marks a source unavailable and stops its signals grounding new claims
 * (PRD §17.6).
 */
export async function markSourceUnavailable(
  db: Client,
  sourceDocumentId: string,
): Promise<JobResult> {
  await db.execute({
    sql: `UPDATE source_documents SET availability = 'unavailable', excerpt = NULL WHERE id = ?`,
    args: [sourceDocumentId],
  });

  const affected = await db.execute({
    sql: `UPDATE signals SET evidence = NULL WHERE source_document_id = ?`,
    args: [sourceDocumentId],
  });

  return {
    kind: 'refresh_signals',
    ok: true,
    detail: { signalsUngrounded: Number(affected.rowsAffected ?? 0) },
  };
}

/**
 * Works a pending deletion job to completion, recording what was removed so
 * processing status can be demonstrated (PRD §17.2).
 */
export async function processDeletion(db: Client, deletionJobId: string): Promise<JobResult> {
  const job = await queryOne<{ id: string; person_id: string | null; status: string }>(
    db,
    'SELECT id, person_id, status FROM deletion_jobs WHERE id = ?',
    [deletionJobId],
  );

  if (!job) return { kind: 'process_deletion', ok: false, detail: { reason: 'no_job' } };
  if (job.status === 'completed') {
    return { kind: 'process_deletion', ok: true, detail: { alreadyDone: true } };
  }

  const counts: Record<string, number> = {};

  if (job.person_id) {
    for (const table of ['signals', 'scores', 'recommendations', 'social_identities']) {
      const result = await db.execute({
        sql: `DELETE FROM ${table} WHERE person_id = ?`,
        args: [job.person_id],
      });
      counts[table] = Number(result.rowsAffected ?? 0);
    }

    await db.execute({
      sql: `UPDATE people SET status = 'deleted', outreach_eligible = 0, display_name = '[deleted]',
            first_name = NULL, last_name = NULL, current_title = NULL, location = NULL,
            updated_at = ? WHERE id = ?`,
      args: [now(), job.person_id],
    });
    const followUps = await db.execute({
      sql: 'DELETE FROM inbox_follow_ups WHERE person_id = ?',
      args: [job.person_id],
    });
    counts.inbox_follow_ups = Number(followUps.rowsAffected ?? 0);
  }

  const stamp = now();
  await db.batch([
    {
      sql: `UPDATE deletion_jobs SET status = 'completed', deleted_counts_json = ?,
            started_at = COALESCE(started_at, ?), completed_at = ? WHERE id = ?`,
      args: [JSON.stringify(counts), stamp, stamp, deletionJobId],
    },
    {
      sql: `UPDATE privacy_requests SET status = 'completed', completed_at = ?
             WHERE id = (SELECT privacy_request_id FROM deletion_jobs WHERE id = ?)`,
      args: [stamp, deletionJobId],
    },
  ]);

  return { kind: 'process_deletion', ok: true, detail: { counts } };
}

function freshestAgeDays(signals: readonly DecayableSignal[]): number {
  const stamps = signals
    .map((s) => Date.parse(s.sourceTimestamp ?? s.observedAt))
    .filter((n) => !Number.isNaN(n));

  if (stamps.length === 0) return Number.POSITIVE_INFINITY;
  return (Date.now() - Math.max(...stamps)) / 86_400_000;
}

function parseArray(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export type { Network };
