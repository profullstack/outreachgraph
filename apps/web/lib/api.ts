/**
 * Server-side API client.
 *
 * The PWA never queries Turso — it goes through `/api/v1`, the same surface a
 * CLI or CRM plugin would use (PRD §24). Both run in one container, so this
 * calls the supervisor on loopback and forwards the caller's session cookie,
 * which is what makes every request act as the signed-in user rather than as
 * a shared service identity.
 */

import { cache } from 'react';
import { cookies, headers } from 'next/headers';
import type { Channel, LinkPostNetwork } from '@outreachgraph/domain';
import type {
  ApprovalCard,
  CurrentUser,
  EmailIntegrationView,
  HandoffView,
  ListeningView,
  ProductSummaryView,
  ProspectDetail,
  ProspectRow,
  SignalRow,
  SmtpPresetView,
  TeamView,
} from './types';

export type {
  ApprovalBucket,
  ApprovalCard,
  ApprovalHold,
  CurrentUser,
  HandoffView,
  IdentityRow,
  ListeningView,
  ProspectDetail,
  ProspectRow,
  SignalRow,
  SubredditSuggestionView,
  TeamInvitationView,
  TeamMemberView,
  TeamView,
  WorkspaceOptionView,
} from './types';
export { relativeTime } from './format';

/**
 * Reads an environment variable at request time.
 *
 * Next.js statically replaces `process.env.SOME_NAME` during the build, so a
 * variable absent at build time is baked in as `undefined` forever — the
 * deployed app once dropped its auth headers this way and 401'd on every
 * request. Indexing with a non-literal key defeats that substitution.
 */
function runtimeEnv(name: string): string | undefined {
  const key = String(name);
  return process.env[key];
}

/** The supervisor's port; the API is mounted on it under /api. */
function baseUrl(): string {
  return runtimeEnv('INTERNAL_API_URL') ?? `http://127.0.0.1:${runtimeEnv('PORT') ?? '8080'}`;
}

export class ApiUnavailableError extends Error {
  constructor(cause: unknown) {
    super('the API is not reachable');
    this.name = 'ApiUnavailableError';
    this.cause = cause;
  }
}

/** The caller is not signed in. Pages turn this into a redirect to /login. */
export class NotAuthenticatedError extends Error {
  constructor() {
    super('not signed in');
    this.name = 'NotAuthenticatedError';
  }
}

/**
 * `cache: 'no-store'` because approval state and policy decisions must never
 * be stale — the same reason the service worker refuses to cache `/api`.
 *
 * Wrapped in React's `cache` so one render pass reads each path once. That is
 * not a freshness compromise: within a single render two reads of one URL
 * showing two different answers would be a bug, not extra accuracy. It is what
 * lets the guidance panel ask for the state a page has usually already
 * fetched without doubling that page's API calls.
 */
const requestJson = cache(async (path: string): Promise<unknown> => {
  const jar = await cookies();
  const cookieHeader = jar
    .getAll()
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');

  let response: Response;

  try {
    response = await fetch(`${baseUrl()}/api/v1${path}`, {
      cache: 'no-store',
      headers: cookieHeader ? { cookie: cookieHeader } : {},
    });
  } catch (error) {
    throw new ApiUnavailableError(error);
  }

  if (response.status === 401 || response.status === 403) {
    throw new NotAuthenticatedError();
  }

  if (!response.ok) {
    throw new Error(`API ${response.status} for ${path}`);
  }

  return await response.json();
});

/** The typed face of the memoized reader above. */
async function request<T>(path: string): Promise<T> {
  return (await requestJson(path)) as T;
}

export async function fetchMe(): Promise<CurrentUser> {
  return request<CurrentUser>('/auth/me');
}

/** The signed-in person's own profile (@profullstack/profile): the six fields. */
export type MyProfileView = Record<
  'email' | 'first_name' | 'last_name' | 'company_domain' | 'job_title' | 'linkedin_url',
  string | null
>;

export async function fetchMyProfile(): Promise<MyProfileView> {
  const body = await request<{ profile?: MyProfileView } & Partial<MyProfileView>>('/me/profile');
  const profile = (body.profile ?? body) as Partial<MyProfileView>;
  return {
    email: profile.email ?? null,
    first_name: profile.first_name ?? null,
    last_name: profile.last_name ?? null,
    company_domain: profile.company_domain ?? null,
    job_title: profile.job_title ?? null,
    linkedin_url: profile.linkedin_url ?? null,
  };
}

/** What the workspace believes about one of its products, for the setup page. */
export interface WorkspaceProfileView {
  readonly configured: boolean;
  readonly offeringId?: string;
  readonly url?: string;
  readonly offering?: { readonly name: string; readonly category: string };
  readonly products?: ProductSummaryView[];
}

/**
 * Loads one product's profile.
 *
 * Omitting the id loads the first, which is what every caller wanted back when
 * a workspace could only describe one thing.
 */
export async function fetchProfile(offeringId?: string): Promise<WorkspaceProfileView> {
  const query = offeringId ? `?offeringId=${encodeURIComponent(offeringId)}` : '';
  return request<WorkspaceProfileView>(`/onboarding/profile${query}`);
}

export async function fetchProducts(): Promise<ProductSummaryView[]> {
  const body = await request<{ products: ProductSummaryView[] }>('/products');
  return body.products;
}

/** Who else is in the organization, and who has been invited but not answered. */
export async function fetchTeam(): Promise<TeamView> {
  return request<TeamView>('/team');
}

export interface InvitationPreviewView {
  organizationId: string;
  organizationName: string;
  email: string;
  role: string;
}

/**
 * What an invitation link says, before the holder has an account.
 *
 * Unauthenticated on the API side, and undefined here for anything the server
 * would not honour — unknown, spent, withdrawn or expired. The four are not
 * distinguished on purpose, so the page says "this link is no longer good"
 * rather than telling a stranger which kind of token they are holding.
 */
export async function fetchInvitationPreview(
  token: string,
): Promise<InvitationPreviewView | undefined> {
  try {
    const body = await request<{ invitation: InvitationPreviewView }>(
      `/auth/invitations/${encodeURIComponent(token)}`,
    );
    return body.invitation;
  } catch (error) {
    // A dead API is a different answer from a dead link, and only the second
    // is this function's to give.
    if (error instanceof ApiUnavailableError) throw error;
    return undefined;
  }
}

export type ApprovalFilter = 'all' | 'ready' | 'needs_draft' | 'research';

/** The channel axis: how the card would be acted on, not what stage it is at. */
export type ChannelFilter = 'all' | Channel;

export interface ApprovalQueue {
  readonly recommendations: ApprovalCard[];
  readonly counts: {
    readonly buckets: Record<ApprovalFilter, number>;
    readonly channels: Record<ChannelFilter, number>;
    /** Ready cards the address limits will refuse right now. */
    readonly held?: number;
    /** Ready cards that would actually go out: `buckets.ready` minus `held`. */
    readonly approvable?: number;
  };
  readonly filter: ApprovalFilter;
  readonly channel: ChannelFilter;
}

export async function fetchApprovals(
  filter: ApprovalFilter = 'ready',
  limit = 50,
  channel: ChannelFilter = 'all',
): Promise<ApprovalQueue> {
  return await request<ApprovalQueue>(
    `/recommendations?limit=${limit}&filter=${encodeURIComponent(filter)}` +
      `&channel=${encodeURIComponent(channel)}`,
  );
}

/** Approved work waiting for a person to do it by hand, oldest first. */
export async function fetchHandoffs(limit = 200): Promise<HandoffView[]> {
  const body = await request<{ handoffs: HandoffView[] }>(`/handoffs?limit=${limit}`);
  return body.handoffs;
}

/** One post about a link, for one network: a hand-off card the person posts. */
export interface LinkPostView {
  readonly id: string;
  readonly batchId: string;
  readonly network: LinkPostNetwork;
  readonly label: string;
  readonly url: string;
  readonly pageTitle?: string;
  /** Ready to paste (Reddit, HN: the first comment). */
  readonly text: string;
  /** The post without the link; what an edit starts from. */
  readonly body: string;
  readonly title?: string;
  readonly subreddit?: string;
  readonly mastodonInstance?: string;
  readonly chars: number;
  readonly limit?: number;
  readonly overLimit: boolean;
  readonly openUrl?: string;
  readonly openLabel: string;
  readonly steps: string[];
  readonly notes?: string;
  readonly status: 'open' | 'done' | 'skipped';
  readonly postedUrl?: string;
  readonly regenerations: number;
  readonly createdAt: string;
}

export interface SavedLinkView {
  readonly url: string;
  readonly title?: string;
  readonly lastUsedAt: string;
}

export interface LinkPostsView {
  readonly posts: LinkPostView[];
  /** Every link drafted from, newest first. */
  readonly links?: SavedLinkView[];
  readonly draftingEnabled: boolean;
}

export async function fetchLinkPosts(): Promise<LinkPostsView> {
  return request<LinkPostsView>('/link-posts?status=open&limit=200');
}

export type ContentDraftKind = 'social' | 'newsletter' | 'article';
export type ContentDraftStatus = 'draft' | 'ready' | 'archived';

export interface ContentDraftView {
  readonly id: string;
  readonly offeringId?: string;
  readonly kind: ContentDraftKind;
  readonly title: string;
  readonly topic: string;
  readonly audience?: string;
  readonly notes?: string;
  readonly body: string;
  readonly model?: string;
  readonly status: ContentDraftStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ContentStudioView {
  readonly drafts: ContentDraftView[];
  readonly draftingEnabled: boolean;
}

export async function fetchContentDrafts(): Promise<ContentStudioView> {
  return request<ContentStudioView>('/content-drafts');
}

export async function fetchSignals(): Promise<SignalRow[]> {
  return (await fetchSignalPage()).signals;
}

/** One page of the feed, and the cursor for the next (null at the end). */
export async function fetchSignalPage(): Promise<{
  signals: SignalRow[];
  nextCursor: string | null;
}> {
  const body = await request<{ signals: SignalRow[]; next_cursor?: string | null }>(
    '/signals?limit=50',
  );
  return { signals: body.signals, nextCursor: body.next_cursor ?? null };
}

export async function fetchProspects(): Promise<ProspectRow[]> {
  const body = await request<{ people: ProspectRow[] }>('/people?limit=100');
  return body.people;
}

export async function fetchProspect(id: string): Promise<ProspectDetail> {
  return request<ProspectDetail>(`/people/${encodeURIComponent(id)}`);
}

export interface CampaignRow {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly approval_mode: string;
  readonly seed_kind: string | null;
  readonly seed_value: string | null;
  readonly created_at: string;
  readonly started_at: string | null;
}

export interface JobPostContactView {
  readonly id: string;
  readonly name: string;
  readonly profileUrl: string;
  readonly headline?: string;
  readonly snippet?: string;
  readonly role: string;
  readonly score: number;
  readonly email?: string;
  readonly personId?: string;
  readonly onCompanySite?: boolean;
}

export interface JobPostView {
  readonly id: string;
  readonly url: string;
  readonly source: string;
  readonly campaignId?: string;
  readonly title?: string;
  readonly company?: string;
  readonly companyDomain?: string;
  readonly location?: string;
  readonly remote?: boolean;
  readonly salary?: string;
  readonly agency: boolean;
  readonly publishedEmails: readonly string[];
  readonly keyword?: string;
  readonly status: string;
  readonly notes?: string;
  readonly lastError?: string;
  readonly createdAt: string;
  readonly contacts: readonly JobPostContactView[];
}

export interface JobPostsView {
  readonly jobPosts: readonly JobPostView[];
  readonly statuses: readonly string[];
  readonly boards: readonly string[];
  readonly searchEnabled: boolean;
}

export async function fetchJobPosts(): Promise<JobPostsView> {
  return request<JobPostsView>('/job-posts');
}

// ---------------------------------------------------------- lead sources

export interface LeadSourceView {
  readonly id: string;
  readonly label: string;
  readonly homepage: string;
  readonly license: string;
  readonly enabled: boolean;
  readonly dailyCap: number;
  readonly addedToday: number;
  readonly companies: number;
  readonly addedTotal: number;
  readonly seenTotal: number;
  readonly runs: number;
  readonly lastRunAt: string | null;
  readonly lastAdded: number | null;
  readonly lastError: string | null;
  readonly nextRunAt: string | null;
  readonly exhaustedAt: string | null;
  readonly everyMinutes: number;
}

export interface LeadBaseView {
  readonly totals: {
    readonly companies: number;
    readonly imported: number;
    readonly people: number;
    readonly peopleWithEmail: number;
    readonly addedToday: number;
    readonly dailyTotal: number;
  };
  readonly sources: readonly LeadSourceView[];
}

export async function fetchLeadSources(): Promise<LeadBaseView> {
  return request<LeadBaseView>('/lead-sources');
}

/** An imported company a pick would choose, with its homepage audit. */
export interface LeadCandidateView {
  readonly id: string;
  readonly domain: string;
  readonly name: string;
  readonly source: string;
  readonly score: number | null;
  readonly grade: string | null;
  readonly issues: number | null;
}

/** Weakest SEO first unless `sort` is `rank`; nothing is queued. */
export async function fetchLeadCandidates(
  options: { maxScore?: number; sort?: 'weak_seo' | 'rank'; limit?: number } = {},
): Promise<{ leads: LeadCandidateView[]; weakScore: number }> {
  const query = new URLSearchParams({ limit: String(options.limit ?? 20) });
  if (options.maxScore !== undefined) query.set('maxScore', String(options.maxScore));
  if (options.sort) query.set('sort', options.sort);
  return request(`/lead-sources/candidates?${query}`);
}

export interface SiteAuditStatsView {
  readonly companies: number;
  readonly leadCompanies: number;
  readonly leadAudited: number;
  readonly weak: number;
  readonly audited: number;
  readonly failed: number;
  readonly neverAudited: number;
  readonly auditedLast24h: number;
  readonly averageScore: number | null;
}

export async function fetchSiteAuditStats(): Promise<SiteAuditStatsView> {
  return request<SiteAuditStatsView>('/site-audits/stats');
}

// ----------------------------------------------------------------- ideas

export interface IdeaView {
  readonly id: string;
  readonly label: string;
  readonly status: 'watching' | 'build' | 'building' | 'dismissed';
  readonly askers: number;
  readonly asks: number;
  readonly demand: number;
  readonly worth: number;
  readonly verdict: 'build' | 'validate' | 'watch' | 'crowded';
  readonly paid: number;
  readonly revenue: string[];
  readonly subs: string[];
  readonly feeds: string[];
  readonly rivals: Array<{ title: string; url: string; postedAt: string }>;
  readonly wants: string[];
  readonly firstAt: string;
  readonly lastAt: string;
  readonly handoffUrl?: string;
  readonly handoffAt?: string;
}

export interface IdeaAskView {
  readonly id: string;
  readonly sub: string;
  readonly title: string;
  readonly url: string;
  readonly author: string;
  readonly postedAt: string;
  readonly wants: string[];
  readonly postScore?: number;
  readonly comments?: number;
  readonly source: string;
  readonly paid: boolean;
  readonly revenue?: string;
}

export interface IdeasView {
  readonly ideas: IdeaView[];
  readonly settings: {
    readonly subs: string[];
    readonly feeds: Array<{ slug: string; role: string; name: string }>;
    readonly enabled: boolean;
    readonly everyMinutes: number;
    readonly buildAt: number;
    readonly windowDays: number;
    readonly lastScannedAt?: string;
    readonly lastResult?: { read: number; found: number; rejected: number; judged: boolean };
  };
  readonly judgeEnabled: boolean;
  readonly buildEnabled: boolean;
}

export async function fetchIdeas(): Promise<IdeasView> {
  return request<IdeasView>('/ideas');
}

export interface LeadMonitorView {
  readonly id: string;
  readonly offeringId?: string;
  readonly name: string;
  readonly url?: string;
  readonly description?: string;
  readonly keywords: string[];
  readonly subreddits: string[];
  readonly exclude: string[];
  readonly sources: string[];
  readonly enabled: boolean;
  readonly everyMinutes: number;
  readonly minIntent: number;
  readonly digest: boolean;
  readonly instantEmail: boolean;
  readonly lastScannedAt?: string;
  readonly lastError?: string;
  readonly lastResult?: {
    read: number;
    stored: number;
    judged: number;
    leads: number;
    failures: Array<{ source: string; reason: string }>;
  };
}

export interface BuyerLeadView {
  readonly id: string;
  readonly monitorId: string;
  readonly monitorName: string;
  readonly source: string;
  readonly url: string;
  readonly title?: string;
  readonly excerpt: string;
  readonly author: string;
  readonly authorUrl?: string;
  readonly container?: string;
  readonly postedAt: string;
  readonly matchedTerm?: string;
  readonly intent: number;
  readonly reason?: string;
  readonly judged: boolean;
  readonly status: 'new' | 'replied' | 'dismissed';
  readonly replyDraft?: string;
  /** 'none' where the community bans self-promotional links. */
  readonly linkPolicy?: 'allowed' | 'none';
  /** What the reply's tagged links brought back, once the pixel reports anything. */
  readonly conversions?: {
    readonly visits: number;
    readonly signups: number;
    readonly purchases: number;
    readonly revenueCents: number;
  };
}

export interface BuyerAttributionView {
  readonly summary: {
    readonly replies: number;
    readonly visits: number;
    readonly signups: number;
    readonly purchases: number;
    readonly revenueCents: number;
    readonly since: string;
  };
  readonly pixel: { readonly script: string; readonly signup: string; readonly purchase: string };
}

export async function fetchBuyerAttribution(): Promise<BuyerAttributionView> {
  return request<BuyerAttributionView>('/buyer-leads/attribution');
}

export interface PublicConversationView {
  readonly source: string;
  readonly where: string;
  readonly title: string;
  readonly url: string;
  readonly fit: number;
  readonly postedAt: string;
}

/** The strongest public posts monitors found lately, for the landing page. Never throws. */
export async function fetchRecentPublicConversations(): Promise<PublicConversationView[]> {
  try {
    const body = await publicRead<{ conversations: PublicConversationView[] }>(
      '/buyers/recent?limit=6',
    );
    return body?.conversations ?? [];
  } catch {
    return [];
  }
}

export interface BuyerLeadsView {
  readonly leads: BuyerLeadView[];
  readonly monitors: LeadMonitorView[];
  readonly judgeEnabled: boolean;
}

export async function fetchBuyerLeads(query = ''): Promise<BuyerLeadsView> {
  return request<BuyerLeadsView>(`/buyer-leads${query}`);
}

export async function fetchCampaigns(): Promise<CampaignRow[]> {
  const body = await request<{ campaigns: CampaignRow[] }>('/campaigns');
  return body.campaigns;
}

export interface FunnelStageView {
  readonly stage: string;
  readonly label: string;
  readonly current: number;
  readonly reached: number;
}

export interface AnalyticsView {
  readonly funnel: {
    readonly stages: readonly FunnelStageView[];
    readonly lost: number;
    readonly total: number;
  };
  readonly sentThisWeek: number;
  readonly repliesThisWeek: number;
  readonly awaitingApproval: number;
  readonly activeCampaigns: number;
  readonly autopilotCampaigns: number;
  readonly medianHoursToContact?: number;
}

export async function fetchAnalytics(campaignId?: string): Promise<AnalyticsView> {
  const query = campaignId ? `?campaignId=${encodeURIComponent(campaignId)}` : '';
  return request<AnalyticsView>(`/analytics${query}`);
}

export interface TimelineSegmentView {
  readonly stage: string;
  readonly enteredAt: string;
  readonly leftAt?: string;
  readonly hours?: number;
}

export interface LeadTimelineView {
  readonly personId: string;
  readonly personName: string;
  readonly companyName?: string;
  readonly currentStage: string;
  readonly opportunity?: number;
  readonly firstSeenAt: string;
  readonly segments: readonly TimelineSegmentView[];
}

export async function fetchTimeline(campaignId?: string): Promise<LeadTimelineView[]> {
  const query = campaignId ? `?campaignId=${encodeURIComponent(campaignId)}&limit=50` : '?limit=50';
  const body = await request<{ leads: LeadTimelineView[] }>(`/analytics/timeline${query}`);
  return body.leads;
}

export interface SettingsView {
  readonly notifyEmail: string | null;
  readonly effectiveNotifyEmail: string | null;
  readonly instantAlerts: boolean;
  readonly dailyDigest: boolean;
  readonly digestHourUtc: number;
  readonly alertMinOpportunity: number;
  readonly autopilotDailyCap: number;
  readonly replyToEmail: string | null;
  readonly bookingUrl: string | null;
  readonly trackLinks: boolean;
  readonly trackingOrigin: string | null;
  readonly trackOpens: boolean;
  /** Autopilot carries out Bluesky follows and replies, spaced and capped. */
  readonly blueskyAutopilot: boolean;
  /** Where tracked links would point if switched on. */
  readonly effectiveTrackingOrigin: string | null;
  readonly lastDigestSentOn: string | null;
  readonly notificationMailerConfigured?: boolean;
}

export async function fetchSettings(): Promise<SettingsView> {
  return request<SettingsView>('/settings');
}

export async function fetchEmailIntegration(): Promise<EmailIntegrationView> {
  return request<EmailIntegrationView>('/integrations/email');
}

export interface ApiKeyView {
  readonly id: string;
  readonly name: string;
  /** The first characters of the secret; the rest is never returned. */
  readonly prefix: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

export async function fetchApiKeys(): Promise<readonly ApiKeyView[]> {
  const body = await request<{ keys: readonly ApiKeyView[] }>('/api-keys');
  return body.keys;
}

export interface CreditPackView {
  readonly id: string;
  readonly name: string;
  readonly credits: number;
  readonly priceUsd: number;
}

export interface CreditPurchaseView {
  readonly id: string;
  readonly pack_id: string;
  readonly credits: number;
  readonly amount_usd: number;
  readonly blockchain: string;
  readonly payment_url: string | null;
  readonly status: string;
  readonly created_at: string;
}

/** A plan on sale, and what one payment for it would do to this account now. */
export interface PlanOfferView {
  readonly id: string;
  readonly name: string;
  readonly priceUsd: number;
  readonly termDays: number;
  readonly prospectsPerMonth: number;
  readonly gridCellsPerMonth: number;
  /** `closed`: this account cannot buy it here; `closedReason` says why. */
  readonly change: 'new' | 'extend' | 'switch' | 'closed';
  /** The paid-until this account would have after paying now. Null when closed. */
  readonly paidUntilAfter: string | null;
  readonly closedReason: string;
}

export interface PlanPurchaseView {
  readonly id: string;
  readonly plan_id: string;
  readonly amount_usd: number;
  readonly term_days: number;
  readonly payment_url: string | null;
  readonly status: string;
  readonly paid_until: string | null;
  readonly created_at: string;
}

export interface BillingView {
  readonly plan: {
    readonly id: string;
    readonly name: string;
    readonly prospectsPerMonth: number;
    /** When the paid term in force ends. Null on Free and on a plan with no end date. */
    readonly paidUntil: string | null;
  };
  readonly usage: { readonly prospectsContacted: number; readonly gridCells: number };
  readonly credits: {
    readonly granted: number;
    readonly spent: number;
    readonly remaining: number;
  };
  readonly onCredits: boolean;
  readonly exhausted: boolean;
  readonly packs: readonly CreditPackView[];
  readonly purchases: readonly CreditPurchaseView[];
  readonly canPurchase: boolean;
  readonly planOffers: readonly PlanOfferView[];
  readonly planPurchases: readonly PlanPurchaseView[];
  /** Payments are configured and this person is an owner or admin. */
  readonly canBuyPlan: boolean;
}

export async function fetchBilling(): Promise<BillingView> {
  return request<BillingView>('/billing');
}

export interface TeamInboxBillingView {
  readonly active: boolean;
  readonly included: boolean;
  readonly paidUntil: string | null;
  readonly priceUsd: number;
  readonly days: number;
  readonly canPurchase: boolean;
  readonly returnStatus: 'pending' | 'confirmed' | 'expired' | null;
}

export async function fetchTeamInboxBilling(purchase?: string): Promise<TeamInboxBillingView> {
  return request(
    `/billing/team-inbox${purchase ? `?purchase=${encodeURIComponent(purchase)}` : ''}`,
  );
}

/**
 * The /checkout page's view (@profullstack/checkout): plain JSON built by the
 * API, which owns the packs, the prices and the session. `search` is the
 * page's own query string, already narrowed by `checkoutSearch`.
 */
export async function fetchCheckoutView(search: string): Promise<Record<string, unknown>> {
  const { view } = await request<{ view: Record<string, unknown> }>(
    `/billing/checkout/view${search}`,
  );
  return view;
}

export async function fetchListening(campaignId: string): Promise<ListeningView> {
  return request<ListeningView>(`/campaigns/${encodeURIComponent(campaignId)}/listening`);
}

export interface CampaignSummaryView extends CampaignRow {
  readonly brief: string | null;
  readonly people: number;
  readonly contacted: number;
  readonly replied: number;
  readonly awaiting_approval: number;
  readonly jobs_pending: number;
  readonly last_activity_at: string | null;
}

export async function fetchCampaignSummaries(): Promise<CampaignSummaryView[]> {
  const body = await request<{ campaigns: CampaignSummaryView[] }>('/campaigns');
  return body.campaigns;
}

export interface CampaignReviewStatsView {
  readonly emails_sent: number;
  readonly replies: number;
  readonly reply_rate: number;
}

export async function fetchCampaignReviewStats(
  campaignId: string,
  since: string,
): Promise<CampaignReviewStatsView> {
  const query = `?since=${encodeURIComponent(since)}`;
  return request<CampaignReviewStatsView>(
    `/autogtm/campaigns/${encodeURIComponent(campaignId)}/analytics${query}`,
  );
}

export interface WorkflowEventView {
  readonly seq: number;
  readonly id: string;
  readonly campaignId?: string;
  readonly personId?: string;
  readonly phase: string;
  readonly level: string;
  readonly message: string;
  readonly detail: Record<string, unknown>;
  readonly occurredAt: string;
}

export interface WorkflowStatusView {
  readonly queue: {
    readonly pending: number;
    readonly running: number;
    readonly failed: number;
    readonly doneToday: number;
    readonly byKind: Record<string, number>;
    readonly oldestPendingAt?: string;
  };
  readonly sending: {
    readonly configured: boolean;
    readonly verified: boolean;
    readonly provider?: string;
    readonly fromEmail?: string;
    readonly sentToday: number;
    readonly failedToday: number;
    readonly dailyCap: number;
  };
  readonly activeCampaigns: number;
  readonly autopilotCampaigns: number;
  readonly busy: boolean;
  readonly latestSeq: number;
  readonly at: string;
}

/**
 * The first paint of the live panel.
 *
 * Rendered on the server so the panel is never blank while `EventSource`
 * connects, and so it says something useful with JavaScript disabled.
 */
export async function fetchStatus(campaignId?: string): Promise<{
  status: WorkflowStatusView;
  events: WorkflowEventView[];
}> {
  const query = campaignId ? `?campaignId=${encodeURIComponent(campaignId)}&limit=40` : '?limit=40';
  return request<{ status: WorkflowStatusView; events: WorkflowEventView[] }>(`/status${query}`);
}

// ------------------------------------------------------------------ cadences

export interface CadenceRowView {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly campaign_id: string | null;
  readonly steps: number;
  readonly active_enrollments: number;
}

export interface CadenceStepView {
  readonly position: number;
  readonly network: string;
  readonly action: string;
  readonly delay_hours: number;
  readonly stop_on_reply: number;
  readonly intent: string | null;
  /** `always` unless the step runs only if connected, clicked, and so on. */
  readonly condition?: string;
  /** On a LinkedIn connect step: hours a later step waits for acceptance. */
  readonly wait_for_acceptance_hours?: number | null;
  /** Alternate intents being tested against `intent` (variant A). */
  readonly variants?: string[];
}

export interface VariantResultView {
  readonly step: number;
  readonly variant: string;
  readonly assigned: number;
  readonly sent: number;
  readonly opened: number;
  readonly clicked: number;
  readonly replied: number;
  readonly replyRate: number | null;
}

export interface CadenceDetailView {
  readonly cadence: {
    readonly id: string;
    readonly name: string;
    readonly status: string;
    readonly campaign_id: string | null;
  };
  readonly steps: CadenceStepView[];
}

export interface EnrollmentRowView {
  readonly id: string;
  readonly person_id: string;
  readonly display_name: string;
  readonly status: string;
  readonly current_step: number;
  readonly next_due_at: string | null;
  readonly stopped_reason: string | null;
  readonly enrolled_at: string;
}

export interface StepRunView {
  readonly step_position: number;
  readonly network: string;
  readonly action: string;
  readonly outcome: string;
  readonly policy_decision: string | null;
  readonly policy_gate: string | null;
  readonly recommendation_id: string | null;
  readonly detail: string | null;
  readonly occurred_at: string;
}

export async function fetchCadences(): Promise<CadenceRowView[]> {
  const body = await request<{ cadences: CadenceRowView[] }>('/cadences');
  return body.cadences;
}

export async function fetchCadence(id: string): Promise<CadenceDetailView> {
  return request<CadenceDetailView>(`/cadences/${encodeURIComponent(id)}`);
}

export async function fetchCadenceVariants(cadenceId: string): Promise<VariantResultView[]> {
  const body = await request<{ variants: VariantResultView[] }>(
    `/cadences/${encodeURIComponent(cadenceId)}/variants`,
  );
  return body.variants;
}

export async function fetchEnrollments(cadenceId: string): Promise<EnrollmentRowView[]> {
  const body = await request<{ enrollments: EnrollmentRowView[] }>(
    `/cadences/${encodeURIComponent(cadenceId)}/enrollments`,
  );
  return body.enrollments;
}

export async function fetchStepRuns(enrollmentId: string): Promise<StepRunView[]> {
  const body = await request<{ runs: StepRunView[] }>(
    `/enrollments/${encodeURIComponent(enrollmentId)}/runs`,
  );
  return body.runs;
}

// ----------------------------------------------------------------- playbooks

export interface PlaybookRowView {
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly audience: string;
  readonly steps: number;
  readonly durationHours: number;
  readonly gridQuestions: string[];
}

export async function fetchPlaybooks(): Promise<PlaybookRowView[]> {
  const body = await request<{ playbooks: PlaybookRowView[] }>('/playbooks');
  return body.playbooks;
}

// --------------------------------------------------------------- research

export interface GridRowView {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly cells_total: number;
  readonly cells_done: number;
  readonly campaign_id: string | null;
  readonly created_at: string;
  readonly completed_at: string | null;
}

export interface GridTableView {
  readonly questions: { readonly id: string; readonly prompt: string }[];
  readonly rows: {
    readonly personId: string;
    readonly displayName: string;
    readonly answers: Record<string, { readonly answer: string | null; readonly status: string }>;
  }[];
  readonly status: string;
  readonly cellsTotal: number;
  readonly cellsDone: number;
}

export async function fetchGrids(): Promise<GridRowView[]> {
  const body = await request<{ grids: GridRowView[] }>('/grids');
  return body.grids;
}

export async function fetchGrid(id: string): Promise<GridTableView> {
  return request<GridTableView>(`/grids/${encodeURIComponent(id)}`);
}

// -------------------------------------------------------------------- rules

export interface RuleRowView {
  readonly id: string;
  readonly name: string;
  readonly trigger: string;
  readonly action: string;
  readonly enabled: number;
  readonly campaign_id: string | null;
  readonly created_at: string;
  readonly fired: number;
  readonly applied: number;
}

export async function fetchRules(): Promise<RuleRowView[]> {
  const body = await request<{ rules: RuleRowView[] }>('/rules');
  return body.rules;
}

// -------------------------------------------------------------------- usage

export interface UsageView {
  readonly plan: {
    readonly id: string;
    readonly name: string;
    readonly prospectsPerMonth: number;
    readonly gridCellsPerMonth: number;
  };
  readonly thisMonth: {
    readonly prospectsContacted: number;
    readonly prospectsRemaining: number;
    readonly gridCells: number;
    readonly gridCellsRemaining: number;
    readonly exhausted: boolean;
  };
}

export async function fetchUsage(): Promise<UsageView> {
  return request<UsageView>('/usage');
}

// ------------------------------------------------------------ sender pool

/** One sending account, as `GET /senders` describes it. */
export interface SenderView {
  readonly id: string;
  readonly network: 'email' | 'linkedin' | 'x';
  readonly label: string | null;
  readonly handle: string | null;
  readonly status: string;
  readonly statusReason: string | null;
  /** As set; null means the network default. */
  readonly dailyCap: number | null;
  readonly configuredCap: number;
  readonly effectiveCapToday: number;
  readonly sentToday: number;
  readonly remainingToday: number;
  readonly warmup: {
    readonly enabled: boolean;
    readonly startedAt: string | null;
    readonly day: number | null;
    readonly rampCapToday: number | null;
    readonly complete: boolean;
  };
  readonly lastUsedAt: string | null;
  readonly connectedAt: string;
}

export async function fetchSenders(): Promise<readonly SenderView[]> {
  const result = await request<{ senders: SenderView[] }>('/senders');
  return result.senders;
}

// ----------------------------------------------------------------- mailboxes

export type BounceRiskView = 'low' | 'medium' | 'high';

export interface MailboxView extends SenderView {
  readonly fromEmail: string | null;
  readonly fromName: string | null;
  readonly domain: string | null;
  readonly provider: string;
  readonly providerLabel: string;
  readonly smtpHost: string | null;
  readonly imapHost: string | null;
  readonly readsReplies: boolean;
  readonly repliesCheckedAt: string | null;
  readonly repliesError: string | null;
  readonly sends30d: number;
  readonly bounces30d: number;
  readonly bounceRisk: BounceRiskView;
  readonly healthScore: number;
  readonly healthIssues: readonly string[];
  readonly warmupNetwork: WarmupNetworkView | null;
}

export interface WarmupNetworkView {
  readonly network: boolean;
  /** The word every warm-up message this mailbox receives ends with. */
  readonly tag: string | null;
  readonly day: number | null;
  readonly targetToday: number | null;
  readonly sentToday: number;
  readonly received14d: number;
  readonly inbox14d: number;
  readonly spam14d: number;
  readonly replied14d: number;
  readonly peers: number;
  readonly lastError: string | null;
}

export interface MailboxesView {
  readonly mailboxes: readonly MailboxView[];
  readonly summary: {
    readonly mailboxes: number;
    readonly active: number;
    readonly sentToday: number;
    readonly capacityToday: number;
    readonly warming: number;
    readonly notReadingReplies: number;
  };
  readonly canConnect: boolean;
  readonly platformFallback: boolean;
  readonly presets: readonly SmtpPresetView[];
}

export async function fetchMailboxes(): Promise<MailboxesView> {
  return request<MailboxesView>('/mailboxes');
}

// ------------------------------------------------------------------ planner

export interface PlannerView {
  readonly period: string;
  readonly quarter: number;
  readonly month: number;
  readonly label: string;
  readonly buyingMode: string;
  readonly whatBuyersAreDoing: string;
  readonly benchmark: string;
  readonly plays: ReadonlyArray<{
    readonly key: string;
    readonly title: string;
    readonly sequence: string;
  }>;
  readonly next: { readonly period: string; readonly label: string };
  readonly tracksEngagement: boolean;
  readonly offerings: ReadonlyArray<{
    readonly offeringId: string;
    readonly name: string;
    readonly enabled: boolean;
    readonly runs: ReadonlyArray<{
      readonly period: string;
      readonly playKey: string;
      readonly campaignId: string | null;
      readonly people: number;
      readonly createdAt: string;
    }>;
  }>;
}

export interface PlannerYearView {
  readonly months: ReadonlyArray<{
    readonly quarter: number;
    readonly month: number;
    readonly label: string;
    readonly buyingMode: string;
    readonly benchmark: string;
    readonly refreshLists: boolean;
    readonly plays: ReadonlyArray<{
      readonly key: string;
      readonly title: string;
      readonly sequence: string;
    }>;
  }>;
}

export async function fetchPlanner(): Promise<PlannerView> {
  return request<PlannerView>('/planner');
}

export async function fetchPlannerYear(): Promise<PlannerYearView> {
  return request<PlannerYearView>('/planner/year');
}

// ------------------------------------------------------- bluesky integration

export interface BlueskyIntegrationView {
  readonly account: {
    readonly connected: boolean;
    readonly handle?: string;
    readonly did?: string;
    readonly connectedAt?: string;
  };
  readonly canConnect: boolean;
}

export async function fetchBlueskyIntegration(): Promise<BlueskyIntegrationView> {
  return request<BlueskyIntegrationView>('/integrations/bluesky');
}

// ------------------------------------------------------------------ inbox

export type InboxFilter = 'need_reply' | 'replied' | 'sent' | 'all';
export type InboxQueue = 'mine' | 'overdue';

export interface InboxFollowUpView {
  readonly ownerUserId: string | null;
  readonly ownerName: string | null;
  readonly dueDate: string | null;
  readonly nextAction: string | null;
  readonly revision: number;
  readonly overdue: boolean;
}

export interface InboxOwnerView {
  readonly userId: string;
  readonly name: string;
}

export interface ReplyLabelView {
  readonly label: string;
  readonly confidence: number | null;
  readonly source?: string | null;
  readonly reason?: string | null;
}

export interface InboxConversationView {
  readonly person_id: string;
  readonly name: string;
  readonly title: string | null;
  readonly company: string | null;
  readonly avatar_url: string | null;
  /** The product of the latest campaign this person heard from. */
  readonly product_id: string | null;
  readonly product_name: string | null;
  readonly networks: readonly string[];
  readonly status: 'need_reply' | 'replied' | 'sent';
  readonly suppressed: boolean;
  readonly messages: {
    readonly inbound: number;
    readonly outbound: number;
    readonly automated: number;
  };
  readonly last_message_at: string;
  readonly last_message_from: 'them' | 'us' | 'automated';
  readonly last_message_preview: string | null;
  readonly label: ReplyLabelView | null;
  readonly pending_reply_id: string | null;
  readonly follow_up?: InboxFollowUpView;
}

export interface InboxMessageView {
  readonly id: string;
  readonly from: 'them' | 'us' | 'automated';
  readonly network: string;
  readonly state: string;
  readonly subject: string | null;
  readonly body: string | null;
  readonly address: string | null;
  readonly at: string;
  readonly original: boolean;
  readonly label: ReplyLabelView | null;
}

export interface PendingReplyView {
  readonly recommendation_id: string;
  readonly action: string;
  readonly reason: string;
  readonly subject: string | null;
  readonly body: string | null;
}

export interface InboxThreadView {
  readonly person: {
    readonly id: string;
    readonly name: string;
    readonly title: string | null;
    readonly company: string | null;
    readonly avatar_url: string | null;
  };
  readonly status: 'need_reply' | 'replied' | 'sent';
  readonly suppressed: boolean;
  readonly messages: readonly InboxMessageView[];
  readonly pending_reply: PendingReplyView | null;
  readonly follow_up?: InboxFollowUpView;
  readonly follow_up_edit?: { readonly owners: readonly InboxOwnerView[] } | null;
}

export async function fetchInbox(
  filter: InboxFilter = 'all',
  label?: string,
  product?: string,
  opts?: { queue?: InboxQueue; before?: string; beforePerson?: string },
): Promise<{
  conversations: InboxConversationView[];
  team_inbox: boolean;
  next_before?: string;
  next_before_person?: string;
}> {
  const query = new URLSearchParams({ filter, limit: '100' });
  if (label) query.set('label', label);
  if (product) query.set('product', product);
  if (opts?.queue) query.set('queue', opts.queue);
  if (opts?.before) query.set('before', opts.before);
  if (opts?.beforePerson) query.set('before_person', opts.beforePerson);
  return request(`/inbox?${query.toString()}`);
}

export async function fetchThread(personId: string): Promise<InboxThreadView> {
  return request<InboxThreadView>(`/inbox/${encodeURIComponent(personId)}`);
}

// ------------------------------------------------------------------ webhooks

export interface WebhookEndpointView {
  readonly id: string;
  readonly kind: 'generic' | 'slack';
  /** The origin and the last few characters; the full URL is never returned. */
  readonly urlHint: string;
  readonly events: readonly string[];
  readonly description: string | null;
  readonly active: boolean;
  readonly failures?: number;
  readonly disabledReason?: string;
  readonly createdAt: string;
  readonly lastDelivery?: {
    readonly status: string;
    readonly statusCode: number | null;
    readonly at: string;
  };
}

export interface WebhooksView {
  readonly endpoints: readonly WebhookEndpointView[];
  readonly events: readonly string[];
  readonly canCreate: boolean;
}

export async function fetchWebhooks(): Promise<WebhooksView> {
  return request<WebhooksView>('/webhooks');
}

export interface CrmConnectionView {
  readonly provider: 'hubspot' | 'pipedrive';
  readonly connected: boolean;
  readonly status?: string;
  readonly connectedAt?: string;
  readonly lastSyncAt?: string;
  readonly lastError?: string;
}

export interface CrmIntegrationView {
  readonly providers: readonly CrmConnectionView[];
  readonly canConnect: boolean;
}

export async function fetchCrmIntegration(): Promise<CrmIntegrationView> {
  return request<CrmIntegrationView>('/integrations/crm');
}

// ------------------------------------------- CoinPay: who is behind on paying

export type BehindAction =
  | 'do_not_chase'
  | 'unreachable'
  | 'retry'
  | 'new_card'
  | 'unfinished'
  | 'call_bank'
  | 'chase'
  | 'remind';

export interface BehindCustomerView {
  readonly key: string;
  readonly name: string;
  readonly email: string | null;
  readonly business_name: string | null;
  readonly action: BehindAction;
  readonly owed: ReadonlyArray<{ currency: string; amount: number }>;
  readonly items: ReadonlyArray<{
    kind: 'invoice' | 'card';
    id: string;
    amount: number;
    currency: string;
    date: string;
    title: string;
    detail: string;
    href: string;
  }>;
  readonly history: { readonly line: string };
}

export interface BehindGroupView {
  readonly action: BehindAction;
  readonly title: string;
  readonly todo: string;
  readonly customers: readonly BehindCustomerView[];
}

/** Every state Today renders. A viewer (403) or an API outage is `undefined`. */
export type CoinPayBehindView =
  | { state: 'not_connected' }
  | { state: 'locked'; message: string }
  | { state: 'error'; message: string }
  | {
      state: 'ok';
      portal_url: string;
      summary: string;
      counts: { customers: number; invoices: number; card_failures: number };
      groups: readonly BehindGroupView[];
    };

export async function fetchCoinPayBehind(): Promise<CoinPayBehindView | undefined> {
  try {
    return await request<CoinPayBehindView>('/integrations/coinpay/behind');
  } catch {
    return undefined;
  }
}

export interface CoinPayIntegrationView {
  readonly connection: { connected: boolean; connectedAt?: string };
  readonly canConnect: boolean;
}

export async function fetchCoinPayIntegration(): Promise<CoinPayIntegrationView | undefined> {
  try {
    return await request<CoinPayIntegrationView>('/integrations/coinpay');
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------ one product's page

export interface ProductLeadView {
  readonly person_id: string;
  readonly name: string;
  readonly title: string | null;
  readonly company: string | null;
  readonly avatar_url: string | null;
  readonly stage: string;
  readonly contact: string;
  readonly match: number | null;
}

export interface ProductMessageView {
  readonly id: string;
  readonly person_id: string;
  readonly name: string;
  readonly company: string | null;
  readonly network: string;
  readonly status: string;
  readonly subject: string | null;
  readonly body: string | null;
  readonly created_at: string;
}

export interface ProductOverviewView {
  readonly product: ProductSummaryView;
  readonly profile: {
    readonly configured: boolean;
    readonly url?: string;
    readonly offering?: {
      readonly name: string;
      readonly category: string;
      readonly description?: string;
      readonly valuePropositions: readonly string[];
      readonly likelyPains: readonly string[];
    };
    readonly icp?: {
      readonly titles: readonly string[];
      readonly seniorities: readonly string[];
      readonly industries: readonly string[];
      readonly keywords: readonly string[];
    };
    readonly voice?: { readonly style: string; readonly maxWords?: number };
  };
  readonly campaign: CampaignSummaryView | null;
  readonly leads: readonly ProductLeadView[];
  readonly messages: readonly ProductMessageView[];
}

export async function fetchProductOverview(offeringId: string): Promise<ProductOverviewView> {
  return request<ProductOverviewView>(`/products/${encodeURIComponent(offeringId)}/overview`);
}

// ------------------------------------------------------------- workflows

export interface WorkflowNodeView {
  readonly id: string;
  readonly type: string;
  readonly label: string;
  readonly after: readonly string[];
  readonly when?: readonly string[];
  readonly config: Readonly<Record<string, unknown>>;
}

export interface WorkflowScheduleView {
  readonly kind: 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'manual' | 'event';
  readonly hour: number;
  readonly minute: number;
  readonly timezone: string;
  readonly weekday?: number;
  readonly event?: string;
}

export interface WorkflowDefinitionView {
  readonly version: 2;
  readonly goal: string;
  readonly nodes: readonly WorkflowNodeView[];
  readonly schedule: WorkflowScheduleView;
}

export interface WorkflowPlanStepView {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly detail: string;
  readonly uses: string;
  readonly after: readonly string[];
  readonly when?: readonly string[];
  readonly sideEffect: boolean;
  readonly warnings: readonly string[];
}

export interface WorkflowView {
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly templateId: string | null;
  readonly status: 'draft' | 'active' | 'paused' | 'archived';
  readonly owner: string | null;
  readonly version: number;
  readonly publishedVersion: number | null;
  readonly unpublishedChanges: boolean;
  readonly campaignId: string | null;
  readonly campaignName: string | null;
  readonly schedule: string;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastRunStatus: string | null;
  readonly failuresThisWeek: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly definition: WorkflowDefinitionView;
  readonly plan: readonly WorkflowPlanStepView[];
}

export interface WorkflowStepLogView {
  readonly id: string;
  readonly type?: string;
  readonly title: string;
  readonly status: string;
  readonly detail: string;
  readonly counts?: Readonly<Record<string, number>>;
  readonly idempotencyKey?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface WorkflowRunView {
  readonly id: string;
  readonly workflowId: string;
  readonly version: number;
  readonly trigger: string;
  readonly status: string;
  readonly slotKey: string;
  readonly attempt: number;
  readonly retryOf: string | null;
  readonly retryAt: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly steps: readonly WorkflowStepLogView[];
  readonly summary: Readonly<Record<string, unknown>>;
  readonly error: string | null;
}

export interface WorkflowVersionView {
  readonly version: number;
  readonly note: string | null;
  readonly createdAt: string;
  readonly published: boolean;
  readonly current: boolean;
}

export interface WorkflowTemplateView {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly prompt: string;
  readonly plan: readonly WorkflowPlanStepView[];
}

/** A 404 from the API, as `undefined`, so a page can call `notFound()`. */
async function requestOrMissing<T>(path: string): Promise<T | undefined> {
  try {
    return await request<T>(path);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('API 404')) return undefined;
    throw error;
  }
}

export async function fetchWorkflows(): Promise<{
  workflows: WorkflowView[];
  jobSearchEnabled: boolean;
}> {
  return request('/workflows');
}

export async function fetchWorkflow(
  id: string,
): Promise<{ workflow: WorkflowView; runs: WorkflowRunView[] } | undefined> {
  return requestOrMissing(`/workflows/${encodeURIComponent(id)}`);
}

export async function fetchWorkflowVersions(id: string): Promise<WorkflowVersionView[]> {
  const body = await requestOrMissing<{ versions: WorkflowVersionView[] }>(
    `/workflows/${encodeURIComponent(id)}/versions`,
  );
  return body?.versions ?? [];
}

export async function fetchWorkflowRun(
  id: string,
  runId: string,
): Promise<{ workflow: { id: string; name: string }; run: WorkflowRunView } | undefined> {
  return requestOrMissing(`/workflows/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`);
}

export async function fetchWorkflowTemplates(): Promise<WorkflowTemplateView[]> {
  const body = await request<{ templates: WorkflowTemplateView[] }>('/workflows/templates');
  return body.templates;
}

/** Invites and the open ?ref= link (@profullstack/affiliates), for /invites. */
export interface InvitesView {
  readonly quota: { total: number; used: number; left: number };
  readonly invites: {
    id: string;
    note: string;
    createdAt: string;
    expiresAt: string | null;
    used: boolean;
    usedAt: string | null;
    revoked: boolean;
  }[];
  readonly affiliateCode: string;
  readonly affiliateUrl: string;
  readonly invitedCount: number;
  readonly bonusProspects: number;
}

export async function fetchInvites(): Promise<InvitesView> {
  return request<InvitesView>('/invites');
}

// ---------------------------------------------------------------- crm (§39)

export type CrmStageView =
  'lead' | 'contacted' | 'replied' | 'meeting' | 'proposal' | 'won' | 'lost';

export interface DealView {
  readonly id: string;
  readonly title: string;
  readonly contactName: string | null;
  readonly contactEmail: string | null;
  readonly company: string | null;
  readonly personId: string | null;
  readonly stage: CrmStageView;
  readonly valueCents: number | null;
  readonly nextStep: string | null;
  readonly source: string;
  readonly lastActivityAt: string | null;
  readonly closedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CrmReminderView {
  readonly id: string;
  readonly dealId: string | null;
  readonly dealTitle: string | null;
  readonly title: string;
  readonly dueAt: string;
  readonly doneAt: string | null;
}

export interface CrmBookingView {
  readonly id: string;
  readonly dealId: string | null;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly guestName: string;
  readonly guestEmail: string;
  readonly guestNote: string | null;
  readonly meetingUrl: string;
  readonly status: string;
}

export interface CrmSummaryView {
  readonly stages: readonly { stage: CrmStageView; deals: number; valueCents: number }[];
  readonly dueReminders: readonly CrmReminderView[];
  readonly upcomingBookings: readonly CrmBookingView[];
  readonly staleDeals: readonly DealView[];
}

export interface BookingPageView {
  readonly handle: string;
  readonly title: string;
  readonly description: string;
  readonly hostName: string;
  readonly durationMinutes: number;
  readonly timezone: string;
  readonly availability: Record<string, { start: string; end: string }[]>;
  readonly bufferMinutes: number;
  readonly minNoticeMinutes: number;
  readonly maxDaysAhead: number;
  readonly active: boolean;
}

export interface OwnBookingPageView {
  readonly page: BookingPageView | null;
  readonly url: string | null;
}

export async function fetchCrmSummary(): Promise<CrmSummaryView> {
  return request<CrmSummaryView>('/crm/summary');
}

export async function fetchDeals(): Promise<{ deals: DealView[] }> {
  return request('/crm/deals?limit=500');
}

export async function fetchOwnBookingPage(): Promise<OwnBookingPageView> {
  return request('/calendar/page');
}

/** What a guest sees of a booking page. */
export interface PublicBookingPageView {
  readonly handle: string;
  readonly title: string;
  readonly description: string;
  readonly hostName: string;
  readonly durationMinutes: number;
  readonly timezone: string;
  readonly maxDaysAhead: number;
}

export interface PublicBookingView {
  readonly page: PublicBookingPageView;
  readonly booking: {
    readonly id: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly guestName: string;
    readonly meetingUrl: string;
    readonly status: string;
  };
}

/**
 * A keyless read for the public booking pages. No cookie: the guest is not a
 * member. The visitor's address is passed on so the API's per-address
 * throttle sees them rather than this loopback.
 */
async function publicRead<T>(path: string): Promise<T | undefined> {
  const incoming = await headers();
  const forwarded: Record<string, string> = {};
  const realIp = incoming.get('x-real-ip');
  if (realIp) forwarded['x-real-ip'] = realIp;
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}/api/v1/public${path}`, {
      cache: 'no-store',
      headers: forwarded,
    });
  } catch (error) {
    throw new ApiUnavailableError(error);
  }
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`API ${response.status} for ${path}`);
  return (await response.json()) as T;
}

export async function fetchPublicBookingPage(
  handle: string,
): Promise<PublicBookingPageView | undefined> {
  const body = await publicRead<{ page: PublicBookingPageView }>(
    `/calendar/${encodeURIComponent(handle)}`,
  );
  return body?.page;
}

export async function fetchPublicBooking(
  id: string,
  token: string,
): Promise<PublicBookingView | undefined> {
  return publicRead<PublicBookingView>(
    `/calendar/bookings/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`,
  );
}
