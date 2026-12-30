/**
 * Data access for the API.
 *
 * Every query here is workspace-scoped. That is not a convention to remember —
 * each function takes `workspaceId` as a required argument, so omitting it is
 * a type error (PRD §34 row-level authorization).
 */

import {
  CHANNELS,
  channelForNetwork,
  INTERNAL_ACTION_KINDS,
  isChannel,
  isNetwork,
  newId,
  OUTBOUND_ACTION_KINDS,
  type ActionKind,
  type Channel,
  type Network,
} from '@outreachgraph/domain';
import { now, queryAll, queryOne, type Client } from '@outreachgraph/db';
import {
  CONTACT_EMAIL_SQL,
  isNonBuyerDesk,
  isWellFormed,
  matchKeysForPerson,
} from '@outreachgraph/pipeline';

export interface PersonRow {
  id: string;
  display_name: string;
  first_name: string | null;
  last_name: string | null;
  current_title: string | null;
  current_company_id: string | null;
  location: string | null;
  avatar_url?: string | null;
  identity_confidence: number;
  status: string;
  outreach_eligible: number;
  believed_minor: number;
  created_at: string;
  updated_at: string;
}

export interface RecommendationRow {
  id: string;
  workspace_id: string;
  campaign_id: string;
  person_id: string;
  action: string;
  network: string;
  priority: number;
  reason: string;
  trigger_signal_id: string | null;
  draft_id: string | null;
  policy_status: string;
  policy_version: string;
  expected_goal: string;
  status: string;
  created_at: string;
  expires_at: string | null;
}

export interface ActionRow {
  id: string;
  workspace_id: string;
  recommendation_id: string;
  person_id: string;
  kind: string;
  network: string;
  mode: string;
  status: string;
  body: string | null;
  external_url: string | null;
  created_at: string;
  executed_at: string | null;
}

export async function getAction(
  db: Client,
  workspaceId: string,
  actionId: string,
): Promise<ActionRow | undefined> {
  return queryOne<ActionRow>(db, 'SELECT * FROM actions WHERE id = ? AND workspace_id = ?', [
    actionId,
    workspaceId,
  ]);
}

export async function getPerson(db: Client, personId: string): Promise<PersonRow | undefined> {
  return queryOne<PersonRow>(db, 'SELECT * FROM people WHERE id = ?', [personId]);
}

/**
 * Whether this workspace holds this person: in a campaign, imported, screened, talked to or in a
 * deal. People are one shared table, so any route that takes a person's id has to ask this before
 * it shows, changes or erases them. Most imported leads are in no campaign yet.
 */
export async function workspaceHoldsPerson(
  db: Client,
  personId: string,
  workspaceId: string,
): Promise<boolean> {
  const tables = [
    'campaign_people',
    'person_emails',
    'person_consent',
    'lead_screens',
    'interactions',
    'recommendations',
    'crm_deals',
  ];
  const row = await queryOne<{ held: number }>(
    db,
    `SELECT 1 AS held WHERE ${tables
      .map((t) => `EXISTS (SELECT 1 FROM ${t} WHERE person_id = ? AND workspace_id = ?)`)
      .join(' OR ')}`,
    tables.flatMap(() => [personId, workspaceId]),
  );
  return row !== undefined;
}

export async function getWorkspace(db: Client, workspaceId: string) {
  return queryOne<{
    id: string;
    organization_id: string;
    auto_merge_threshold: number;
    candidate_threshold: number;
    min_outreach_confidence: number;
    status: string;
  }>(db, 'SELECT * FROM workspaces WHERE id = ?', [workspaceId]);
}

export async function getCampaign(db: Client, workspaceId: string, campaignId: string) {
  return queryOne<{
    id: string;
    workspace_id: string;
    approval_mode: string;
    budget_json: string;
    status: string;
    name: string;
  }>(db, 'SELECT * FROM campaigns WHERE id = ? AND workspace_id = ?', [campaignId, workspaceId]);
}

/**
 * Every campaign's budget in the workspace, for callers deciding about many
 * cards at once. `getCampaign` per recommendation would be one query per card
 * to read a column that a dozen cards share.
 */
export async function campaignBudgets(
  db: Client,
  workspaceId: string,
): Promise<ReadonlyMap<string, string>> {
  const rows = await queryAll<{ id: string; budget_json: string }>(
    db,
    'SELECT id, budget_json FROM campaigns WHERE workspace_id = ?',
    [workspaceId],
  );

  return new Map(rows.map((row) => [row.id, row.budget_json]));
}

export async function getRecommendation(
  db: Client,
  workspaceId: string,
  recommendationId: string,
): Promise<RecommendationRow | undefined> {
  return queryOne<RecommendationRow>(
    db,
    'SELECT * FROM recommendations WHERE id = ? AND workspace_id = ?',
    [recommendationId, workspaceId],
  );
}

/** The approval queue: pending work, highest priority first (PRD §15). */
/**
 * What the approval queue can be narrowed to.
 *
 * The queue was one undifferentiated list, and in practice that made it
 * unusable: production held 73 `refresh_research` cards — internal actions
 * that have no message by definition and never will — against a single email
 * actually waiting for a decision. Every one of the 73 renders as a card with
 * nothing written on it, so the queue reads as "the composer is broken" when
 * it is really "you are looking at the wrong 73 rows".
 */
export const APPROVAL_FILTERS = ['all', 'ready', 'needs_draft', 'research'] as const;
export type ApprovalFilter = (typeof APPROVAL_FILTERS)[number];

export function isApprovalFilter(value: unknown): value is ApprovalFilter {
  return typeof value === 'string' && (APPROVAL_FILTERS as readonly string[]).includes(value);
}

interface ApprovalVisibilityRow {
  action: string;
  network: string;
  expected_goal: string;
  reply_to_interaction_id: string | null;
  queue_email_address: string | null;
}

/** Hide cold email cards that have no usable buyer address. */
function visibleApprovalRow(row: ApprovalVisibilityRow): boolean {
  if (row.action !== 'send_email' || row.network !== 'email') return true;
  if (row.expected_goal === 'continue_conversation' || row.reply_to_interaction_id) return true;

  const address = row.queue_email_address?.trim();
  return Boolean(address && isWellFormed(address) && !isNonBuyerDesk(address));
}

const QUEUE_RECIPIENT_JOIN = `LEFT JOIN companies co ON co.id = p.current_company_id`;
const QUEUE_RECIPIENT_SELECT = `${CONTACT_EMAIL_SQL} AS queue_email_address`;

export async function listPendingRecommendations(
  db: Client,
  workspaceId: string,
  limit: number,
  filter: ApprovalFilter = 'all',
  /** Rows to skip in queue order; how bulk approve pages past held cards. */
  offset = 0,
) {
  const outbound = OUTBOUND_ACTION_KINDS.map(() => '?').join(', ');

  // `ready` is the one that answers "what can I actually approve right now" —
  // an outbound action with a message already written.
  const clause: Readonly<Record<ApprovalFilter, string>> = {
    all: '',
    ready: `AND r.action IN (${outbound}) AND d.id IS NOT NULL`,
    needs_draft: `AND r.action IN (${outbound}) AND d.id IS NULL`,
    research: `AND r.action NOT IN (${outbound})`,
  };

  // Every row carries the bucket it belongs to, whatever the query was
  // narrowed to. That is what lets the page fetch once and switch tabs
  // without going back to the server: the classification the tabs sort by
  // comes from the same SQL that produces the counts, so a client-side tab
  // can never disagree with the badge next to it.
  const bucketExpression = `CASE
              WHEN r.action NOT IN (${outbound}) THEN 'research'
              WHEN d.id IS NOT NULL THEN 'ready'
              ELSE 'needs_draft'
            END AS bucket`;

  // Placeholders bind in the order they appear in the statement, so the
  // bucket expression's arguments come first — it sits in the SELECT list,
  // ahead of the WHERE clause the filter narrows.
  const clauseArgs: string[] = filter === 'all' ? [] : [...OUTBOUND_ACTION_KINDS];

  const batchSize = Math.max(50, limit * 2);
  const visible: Record<string, unknown>[] = [];
  let rawOffset = 0;
  let visibleOffset = 0;

  while (visible.length < limit) {
    const batch = await queryAll<Record<string, unknown> & ApprovalVisibilityRow>(
      db,
      `SELECT r.*, p.kind, p.display_name, p.current_title, p.avatar_url, p.identity_confidence,
            s.summary AS signal_summary, s.source_url AS signal_url,
            s.source_timestamp AS signal_at,
            d.body AS draft_body, d.subject AS draft_subject,
            sc.opportunity,
            ${QUEUE_RECIPIENT_SELECT},
            ${bucketExpression}
       FROM recommendations r
       JOIN people p ON p.id = r.person_id
  ${QUEUE_RECIPIENT_JOIN}
  LEFT JOIN signals s ON s.id = r.trigger_signal_id
  LEFT JOIN drafts d ON d.recommendation_id = r.id
  LEFT JOIN scores sc ON sc.person_id = r.person_id AND sc.campaign_id = r.campaign_id
      WHERE r.workspace_id = ? AND r.status = 'pending'
        AND (r.expires_at IS NULL OR r.expires_at > ?)
        ${clause[filter]}
   ORDER BY r.priority DESC, r.created_at ASC, r.id ASC
      LIMIT ? OFFSET ?`,
      [...OUTBOUND_ACTION_KINDS, workspaceId, now(), ...clauseArgs, batchSize, rawOffset],
    );
    if (batch.length === 0) break;
    rawOffset += batch.length;

    for (const row of batch) {
      if (!visibleApprovalRow(row)) continue;
      if (visibleOffset < offset) {
        visibleOffset += 1;
        continue;
      }

      const { queue_email_address: _queueEmailAddress, ...recommendation } = row;
      visible.push(recommendation);
      if (visible.length >= limit) break;
    }

    if (batch.length < batchSize) break;
  }

  return visible;
}

/**
 * How many pending cards sit in each filter, for the counts on the tabs.
 *
 * Two independent axes, counted in one place because the tabs show both at
 * once: the stage a card is at, and the channel it would be acted on through.
 */
export interface ApprovalCounts {
  readonly buckets: Record<ApprovalFilter, number>;
  readonly channels: Record<ChannelFilter, number>;
}

/** The channel tabs: every channel, plus the view that does not narrow. */
export type ChannelFilter = 'all' | Channel;

export function isChannelFilter(value: unknown): value is ChannelFilter {
  return value === 'all' || (typeof value === 'string' && isChannel(value));
}

/**
 * Folds a network histogram into channel totals.
 *
 * The grouping lives here rather than in a SQL `CASE` on purpose. Spelling the
 * network lists out in SQL would be a second copy of `channelForNetwork`, and
 * the copy that drifts is always the one nothing type-checks — a network added
 * to the domain would silently stop being counted. SQL groups by the column it
 * has; the meaning is applied once, in the language that knows the union.
 *
 * A row whose network is not one the build recognises still counts toward
 * `all`, because it is genuinely pending, and toward no channel, because
 * guessing which tab it belongs on would be worse than leaving it off one.
 */
function foldChannels(
  rows: readonly { network: string; n: number }[],
): Record<ChannelFilter, number> {
  const counts = Object.fromEntries([
    ['all', 0],
    ...CHANNELS.map((channel) => [channel, 0]),
  ]) as Record<ChannelFilter, number>;

  for (const row of rows) {
    const n = Number(row.n ?? 0);
    counts.all += n;
    if (isNetwork(row.network)) counts[channelForNetwork(row.network)] += n;
  }

  return counts;
}

export async function approvalCounts(db: Client, workspaceId: string): Promise<ApprovalCounts> {
  const rows = await queryAll<ApprovalVisibilityRow & { draft_id: string | null }>(
    db,
    `SELECT r.action, r.network, r.expected_goal, r.reply_to_interaction_id,
            d.id AS draft_id, ${QUEUE_RECIPIENT_SELECT}
       FROM recommendations r
       JOIN people p ON p.id = r.person_id
  ${QUEUE_RECIPIENT_JOIN}
  LEFT JOIN drafts d ON d.recommendation_id = r.id
      WHERE r.workspace_id = ? AND r.status = 'pending'
        AND (r.expires_at IS NULL OR r.expires_at > ?)`,
    [workspaceId, now()],
  );

  const buckets: Record<ApprovalFilter, number> = {
    all: 0,
    ready: 0,
    needs_draft: 0,
    research: 0,
  };
  const networkCounts = new Map<string, number>();

  for (const row of rows) {
    if (!visibleApprovalRow(row)) continue;
    const outbound = (OUTBOUND_ACTION_KINDS as readonly string[]).includes(row.action);
    buckets.all += 1;
    if (!outbound) buckets.research += 1;
    else if (row.draft_id !== null) buckets.ready += 1;
    else buckets.needs_draft += 1;
    networkCounts.set(row.network, (networkCounts.get(row.network) ?? 0) + 1);
  }

  const byNetwork = [...networkCounts].map(([network, n]) => ({ network, n }));

  return {
    buckets,
    channels: foldChannels(byNetwork),
  };
}

/**
 * The signal feed, newest first, a page at a time.
 *
 * `before` is the cursor the previous page handed back: the timestamp and id of
 * its last row. Both are needed, because listening often stamps several posts
 * with the same second, and a timestamp alone would skip or repeat them.
 */
export async function listSignals(
  db: Client,
  workspaceId: string,
  limit: number,
  before?: SignalCursor | null,
) {
  const when = 'COALESCE(s.source_timestamp, s.observed_at)';
  return queryAll(
    db,
    `SELECT s.*, p.display_name
       FROM signals s
  LEFT JOIN people p ON p.id = s.person_id
      WHERE s.workspace_id = ?
        ${before ? `AND (${when} < ? OR (${when} = ? AND s.id < ?))` : ''}
   ORDER BY ${when} DESC, s.id DESC
      LIMIT ?`,
    before ? [workspaceId, before.at, before.at, before.id, limit] : [workspaceId, limit],
  );
}

export interface SignalCursor {
  at: string;
  id: string;
}

/** `<timestamp>|<id>`, as the feed hands it out. Anything else reads as no cursor. */
export function parseSignalCursor(raw: string | undefined | null): SignalCursor | null {
  if (!raw) return null;
  const at = raw.lastIndexOf('|');
  if (at <= 0 || at === raw.length - 1) return null;
  return { at: raw.slice(0, at), id: raw.slice(at + 1) };
}

export function signalCursorOf(
  row: { source_timestamp?: unknown; observed_at?: unknown; id?: unknown } | undefined,
): string | null {
  if (!row?.id) return null;
  const at = row.source_timestamp ?? row.observed_at;
  return at ? `${String(at)}|${String(row.id)}` : null;
}

export async function listPersonSignals(db: Client, workspaceId: string, personId: string) {
  return queryAll(
    db,
    `SELECT * FROM signals
      WHERE workspace_id = ? AND person_id = ?
   ORDER BY COALESCE(source_timestamp, observed_at) DESC
      LIMIT 200`,
    [workspaceId, personId],
  );
}

export async function listIdentities(db: Client, personId: string) {
  return queryAll(
    db,
    'SELECT * FROM social_identities WHERE person_id = ? ORDER BY confidence DESC',
    [personId],
  );
}

/**
 * The social profiles their employer published, kept separate from their own.
 *
 * Two lists rather than one merged list on purpose. A company's LinkedIn is a
 * real way to reach the company and is worth showing next to a prospect who
 * has no profile of their own — which, on a site that names its staff and
 * links only its own accounts, is nearly all of them. What it is not is
 * *their* profile, and folding it into `listIdentities` would make the page
 * assert exactly that.
 */
export async function listCompanyIdentities(db: Client, personId: string) {
  return queryAll(
    db,
    `SELECT ci.*, co.name AS company_name
       FROM company_identities ci
       JOIN companies co ON co.id = ci.company_id
       JOIN people p ON p.current_company_id = co.id
      WHERE p.id = ?
   ORDER BY ci.confidence DESC, ci.network`,
    [personId],
  );
}

/** Field-level provenance for the expandable sources panel (PRD §25.2). */
export async function listProvenance(db: Client, personId: string) {
  return queryAll(
    db,
    `SELECT field, value, source_type, provider, source_url, license_class, observed_at, confidence
       FROM field_provenance
      WHERE entity_kind = 'person' AND entity_id = ?
   ORDER BY field`,
    [personId],
  );
}

/**
 * Counts recent actions for the rate-limit gates (PRD §7.7, §18).
 *
 * Both windows come from one pass so the policy check does not need two round
 * trips per recommendation.
 */
export async function actionCounts(
  db: Client,
  workspaceId: string,
  personId: string,
  /**
   * An action to leave out of the counts — the one being executed.
   *
   * Approval creates the action row *after* the policy check, so it never
   * counts against itself there. Re-checking at execution time reads a table
   * that already contains it, and with the default of one action per prospect
   * per week that is enough for every send to be refused by its own existence.
   * The limit is about how often we contact someone, not about how many times
   * we ask permission to.
   */
  excludeActionId?: string,
): Promise<{ today: number; thisProspectThisWeek: number; hoursSinceLast?: number }> {
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();

  const exclude = excludeActionId ? 'AND id != ?' : '';
  const excludeArgs = excludeActionId ? [excludeActionId] : [];

  // Only the actions these limits are about. The policy engine waives every
  // rate limit for an internal action, so counting internal actions here
  // measured one thing and charged it to another: a research sweep over
  // twenty thousand people reported "daily action limit reached (11068/50)"
  // and "only 15h since the last contact" for prospects nobody had ever
  // written to, and the approval queue could never be emptied again.
  const internal = INTERNAL_ACTION_KINDS.map(() => '?').join(', ');
  const countable = `AND kind NOT IN (${internal})`;

  const today = await queryOne<{ n: number }>(
    db,
    // Hand-offs (mode 'manual') are left out of the daily total, by the owner's
    // decision on 2026-09-24. That limit is about how fast the product acts
    // on its own; a card a person carries out by hand is paced by the person.
    // They still count per prospect below, so nobody is contacted twice.
    //
    // And only what went out, as autopilot and the card engine count it
    // (#215, #219). Held approvals and failed sends counted here put the
    // workspace over its daily limit with 41 sent, so every approval was
    // held until midnight UTC (2026-10-27).
    `SELECT count(*) AS n FROM actions
      WHERE workspace_id = ? AND status IN ('completed', 'executing')
        AND COALESCE(executed_at, created_at) >= ?
        AND mode != 'manual'
        ${countable} ${exclude}`,
    [workspaceId, dayAgo, ...INTERNAL_ACTION_KINDS, ...excludeArgs],
  );

  const week = await queryOne<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM actions
      WHERE workspace_id = ? AND person_id = ? AND created_at >= ? AND status != 'cancelled'
        ${countable} ${exclude}`,
    [workspaceId, personId, weekAgo, ...INTERNAL_ACTION_KINDS, ...excludeArgs],
  );

  const last = await queryOne<{ created_at: string }>(
    db,
    `SELECT created_at FROM actions
      WHERE workspace_id = ? AND person_id = ? AND status != 'cancelled'
        ${countable} ${exclude}
   ORDER BY created_at DESC LIMIT 1`,
    [workspaceId, personId, ...INTERNAL_ACTION_KINDS, ...excludeArgs],
  );

  const hoursSinceLast = last ? (Date.now() - Date.parse(last.created_at)) / 3_600_000 : undefined;

  return {
    today: Number(today?.n ?? 0),
    thisProspectThisWeek: Number(week?.n ?? 0),
    ...(hoursSinceLast === undefined ? {} : { hoursSinceLast }),
  };
}

export interface ContactAddress {
  readonly address: string;
  /** True when this is the company's inbox rather than the person's own. */
  readonly shared: boolean;
}

/**
 * The address an email to this person would actually be delivered to.
 *
 * Mirrors `pickEmailRecipient` in `@outreachgraph/pipeline` deliberately: the
 * policy engine has to count against the same mailbox the sender will use, and
 * if the two ever disagree the limits are protecting an address nobody writes
 * to. Personal identity first, company inbox second, nothing third.
 */
export async function resolveContactAddress(
  db: Client,
  personId: string,
): Promise<ContactAddress | undefined> {
  const personal = await queryOne<{ handle: string }>(
    db,
    `SELECT handle FROM social_identities
      WHERE person_id = ? AND network = 'email' AND handle IS NOT NULL AND trim(handle) <> ''
   ORDER BY confidence DESC LIMIT 1`,
    [personId],
  );
  if (personal?.handle) return { address: personal.handle.trim().toLowerCase(), shared: false };

  // An imported address is the person's own too: they gave it to us, with
  // consent recorded on the import. Personal, not shared.
  const imported = await queryOne<{ address: string }>(
    db,
    `SELECT pe.address FROM person_emails pe
      WHERE pe.person_id = ? AND NOT (pe.source = 'pattern' AND pe.verified = 0)
      ORDER BY pe.created_at LIMIT 1`,
    [personId],
  );
  if (imported?.address) return { address: imported.address.trim().toLowerCase(), shared: false };

  const company = await queryOne<{ contact_email: string }>(
    db,
    `SELECT co.contact_email FROM people p
       JOIN companies co ON co.id = p.current_company_id
      WHERE p.id = ? AND co.contact_email IS NOT NULL AND trim(co.contact_email) <> ''`,
    [personId],
  );
  if (company?.contact_email) {
    return { address: company.contact_email.trim().toLowerCase(), shared: true };
  }

  return undefined;
}

/**
 * How much mail one address has had, regardless of who it was addressed to.
 *
 * Counted from `interactions` rather than `actions` because an interaction is
 * the record of something that actually went out. An approved action that has
 * not been sent has not reached anyone's inbox, and refusing on account of it
 * would block the very send it is waiting for.
 */
export async function addressCounts(
  db: Client,
  workspaceId: string,
  address: string,
  /** The action being executed, which must not count against its own limit. */
  excludeActionId?: string,
): Promise<{ thisWeek: number; hoursSinceLast?: number }> {
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const exclude = excludeActionId ? 'AND (action_id IS NULL OR action_id != ?)' : '';
  const excludeArgs = excludeActionId ? [excludeActionId] : [];

  const week = await queryOne<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM interactions
      WHERE workspace_id = ? AND contact_address = ? AND direction = 'outbound'
        AND occurred_at >= ? ${exclude}`,
    [workspaceId, address, weekAgo, ...excludeArgs],
  );

  const last = await queryOne<{ occurred_at: string }>(
    db,
    `SELECT occurred_at FROM interactions
      WHERE workspace_id = ? AND contact_address = ? AND direction = 'outbound' ${exclude}
   ORDER BY occurred_at DESC LIMIT 1`,
    [workspaceId, address, ...excludeArgs],
  );

  const hoursSinceLast = last ? (Date.now() - Date.parse(last.occurred_at)) / 3_600_000 : undefined;

  return {
    thisWeek: Number(week?.n ?? 0),
    ...(hoursSinceLast === undefined ? {} : { hoursSinceLast }),
  };
}

/** Address usage for one pending card, keyed by the recommendation it belongs to. */
export interface PendingAddressUsage {
  readonly recommendationId: string;
  readonly campaignId: string;
  readonly address: string;
  readonly shared: boolean;
  readonly thisWeek: number;
  readonly hoursSinceLast?: number;
  /** Whether a message is already written, i.e. whether this card is `ready`. */
  readonly hasDraft: boolean;
}

/**
 * The address gates' inputs for every pending email card, in one statement.
 *
 * `resolveContactAddress` plus `addressCounts` is four queries per card. The
 * approval queue returns up to two hundred, and a Turso round trip is not
 * free, so the per-card version would be eight hundred sequential HTTP calls
 * to render one page. This asks the same questions set-at-a-time.
 *
 * The resolution order is `resolveContactAddress`'s, spelled again in SQL
 * because a correlated subquery cannot call a TypeScript function: personal
 * address first, the company inbox only as a fallback, and `shared` is exactly
 * "we fell back". Cards with no address at all are absent from the result —
 * they are blocked for a different reason, which the send path already
 * reports, and inventing an address gate for them would be a lie.
 */
export async function pendingAddressUsage(
  db: Client,
  workspaceId: string,
): Promise<readonly PendingAddressUsage[]> {
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();

  const rows = await queryAll<{
    recommendation_id: string;
    campaign_id: string;
    address: string;
    shared: number;
    this_week: number;
    last_at: string | null;
    has_draft: number;
    expected_goal: string;
    reply_to_interaction_id: string | null;
  }>(
    db,
    `WITH candidate AS (
        SELECT r.id AS recommendation_id, r.campaign_id AS campaign_id,
               r.expected_goal, r.reply_to_interaction_id,
               EXISTS (SELECT 1 FROM drafts d WHERE d.recommendation_id = r.id) AS has_draft,
               COALESCE(
                 (SELECT lower(trim(si.handle)) FROM social_identities si
                   WHERE si.person_id = r.person_id AND si.network = 'email'
                     AND si.handle IS NOT NULL AND trim(si.handle) <> ''
                ORDER BY si.confidence DESC LIMIT 1),
                 (SELECT lower(trim(pe.address)) FROM person_emails pe
                   WHERE pe.person_id = r.person_id AND pe.workspace_id = r.workspace_id
                ORDER BY pe.created_at LIMIT 1)
               ) AS personal,
               (SELECT lower(trim(co.contact_email)) FROM people p
                  JOIN companies co ON co.id = p.current_company_id
                 WHERE p.id = r.person_id AND co.contact_email IS NOT NULL
                   AND trim(co.contact_email) <> '') AS company
          FROM recommendations r
          JOIN people p ON p.id = r.person_id
     LEFT JOIN companies co ON co.id = p.current_company_id
         WHERE r.workspace_id = ? AND r.status = 'pending' AND r.network = 'email'
      )
      SELECT candidate.recommendation_id, candidate.campaign_id,
             COALESCE(candidate.personal, candidate.company) AS address,
             CASE WHEN candidate.personal IS NULL THEN 1 ELSE 0 END AS shared,
             candidate.has_draft, candidate.expected_goal, candidate.reply_to_interaction_id,
             (SELECT count(*) FROM interactions i
               WHERE i.workspace_id = ? AND i.contact_address = COALESCE(candidate.personal, candidate.company)
                 AND i.direction = 'outbound' AND i.occurred_at >= ?) AS this_week,
             (SELECT max(i.occurred_at) FROM interactions i
               WHERE i.workspace_id = ? AND i.contact_address = COALESCE(candidate.personal, candidate.company)
                 AND i.direction = 'outbound') AS last_at
        FROM candidate
       WHERE COALESCE(candidate.personal, candidate.company) IS NOT NULL
         AND trim(COALESCE(candidate.personal, candidate.company)) <> ''`,
    [workspaceId, workspaceId, weekAgo, workspaceId],
  );

  return rows
    .filter(
      (row) =>
        row.expected_goal === 'continue_conversation' ||
        row.reply_to_interaction_id !== null ||
        (isWellFormed(row.address) && !isNonBuyerDesk(row.address)),
    )
    .map((row) => {
      const hoursSinceLast = row.last_at
        ? (Date.now() - Date.parse(row.last_at)) / 3_600_000
        : undefined;

      return {
        recommendationId: row.recommendation_id,
        campaignId: row.campaign_id,
        address: row.address,
        shared: Number(row.shared) === 1,
        thisWeek: Number(row.this_week ?? 0),
        hasDraft: Number(row.has_draft) === 1,
        ...(hoursSinceLast === undefined ? {} : { hoursSinceLast }),
      };
    });
}

/**
 * Whether this contact has written back.
 *
 * Checked by person *and* by address: a reply from a shared inbox answers on
 * behalf of everyone who was written to there, and continuing to mail
 * colleagues after someone at the company has replied is the same mistake in
 * a thinner disguise.
 */
export async function conversationOpen(
  db: Client,
  workspaceId: string,
  personId: string,
  address?: string,
): Promise<boolean> {
  const byPerson = await queryOne<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM interactions
      WHERE workspace_id = ? AND person_id = ? AND direction = 'inbound'`,
    [workspaceId, personId],
  );
  if (Number(byPerson?.n ?? 0) > 0) return true;

  if (!address) return false;

  const byAddress = await queryOne<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM interactions
      WHERE workspace_id = ? AND contact_address = ? AND direction = 'inbound'`,
    [workspaceId, address],
  );
  return Number(byAddress?.n ?? 0) > 0;
}

/** True when any suppression key matches this person (PRD §17.3). */
export async function isSuppressed(
  db: Client,
  workspaceId: string,
  matchKeys: readonly string[],
): Promise<boolean> {
  if (matchKeys.length === 0) return false;

  const placeholders = matchKeys.map(() => '?').join(', ');
  const row = await queryOne<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM suppression_keys
      WHERE match_key IN (${placeholders})
        AND (scope = 'global' OR workspace_id = ?)`,
    [...matchKeys, workspaceId],
  );

  return Number(row?.n ?? 0) > 0;
}

/** Match keys for a person, used for suppression lookup. */
export async function suppressionKeysForPerson(db: Client, personId: string): Promise<string[]> {
  return matchKeysForPerson(db, personId);
}

export async function hasConnectedAccount(
  db: Client,
  workspaceId: string,
  network: Network,
): Promise<boolean> {
  const row = await queryOne<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM integration_accounts
      WHERE workspace_id = ? AND network = ? AND status = 'active'`,
    [workspaceId, network],
  );
  return Number(row?.n ?? 0) > 0;
}

export async function featureFlags(
  db: Client,
  workspaceId: string,
): Promise<Record<string, boolean>> {
  const rows = await queryAll<{ key: string; enabled: number }>(
    db,
    'SELECT key, enabled FROM feature_flags WHERE workspace_id IS NULL OR workspace_id = ?',
    [workspaceId],
  );

  const flags: Record<string, boolean> = {};
  for (const row of rows) {
    flags[row.key] = row.enabled === 1;
  }
  return flags;
}

export interface RecordActionInput {
  readonly workspaceId: string;
  readonly recommendationId: string;
  readonly personId: string;
  readonly kind: ActionKind;
  readonly network: Network;
  readonly mode: 'official_api' | 'manual' | 'crm' | 'customer_managed';
  readonly body?: string;
  readonly externalUrl?: string;
}

export async function recordAction(db: Client, input: RecordActionInput): Promise<string> {
  const id = newId('action');
  await db.execute({
    sql: `INSERT INTO actions (id, workspace_id, recommendation_id, person_id, kind, network,
          mode, status, body, external_url, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
    args: [
      id,
      input.workspaceId,
      input.recommendationId,
      input.personId,
      input.kind,
      input.network,
      input.mode,
      input.body ?? null,
      input.externalUrl ?? null,
      now(),
    ],
  });
  return id;
}

export interface AuditInput {
  readonly workspaceId?: string;
  readonly actorKind: 'user' | 'system' | 'worker';
  readonly actorId?: string;
  readonly eventType: string;
  readonly entityKind?: string;
  readonly entityId?: string;
  readonly detail?: unknown;
}

/** Append-only audit trail (PRD §18, §20.9). */
export async function audit(db: Client, input: AuditInput): Promise<void> {
  await db.execute({
    sql: `INSERT INTO audit_events (id, workspace_id, actor_kind, actor_id, event_type,
          entity_kind, entity_id, detail_json, occurred_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      newId('auditEvent'),
      input.workspaceId ?? null,
      input.actorKind,
      input.actorId ?? null,
      input.eventType,
      input.entityKind ?? null,
      input.entityId ?? null,
      JSON.stringify(input.detail ?? {}),
      now(),
    ],
  });
}

export async function recordUsage(
  db: Client,
  workspaceId: string,
  unit: string,
  quantity: number,
  costUsd = 0,
  provider?: string,
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO usage_events (id, workspace_id, unit, quantity, cost_usd, provider, occurred_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [newId('usageEvent'), workspaceId, unit, quantity, costUsd, provider ?? null, now()],
  });
}
