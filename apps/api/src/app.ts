/**
 * The OutreachGraph API (PRD §23, §24).
 *
 * Built as a factory taking its database so tests drive a real app against a
 * temporary database rather than a mock. Every UI feature goes through these
 * same routes, which is what later makes a CLI, CRM plugins and customer
 * tooling possible without a second implementation (PRD §24).
 */

import { SecretsLockedError, type SecretVault } from '@outreachgraph/secrets';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import {
  addProspectSchema,
  approveRecommendationSchema,
  connectEmailAccountSchema,
  createSuppressionSchema,
  decideEmailCandidateSchema,
  executeActionSchema,
  backfillDraftsSchema,
  campaignLimitsSchema,
  autoReplySchema,
  recordReplySchema,
  forgotPasswordSchema,
  loginSchema,
  resetPasswordSchema,
  privacyRequestSchema,
  registerSchema,
  snoozeRecommendationSchema,
  updateSenderSchema,
  detectMailboxSchema,
  workspaceProfileSchema,
} from '@outreachgraph/contracts';
import {
  channelForNetwork,
  isNetwork,
  isOutboundAction,
  newId,
  OUTBOUND_ACTION_KINDS,
  type ActionKind,
  type Network,
} from '@outreachgraph/domain';
import { now, queryAll, queryOne, type Client } from '@outreachgraph/db';
import {
  createProfileStore,
  mountProfileRoutes,
  saveOpenProfileContact,
  saveSignupProfile,
  validateProfile,
} from '@profullstack/profile';
import {
  actorFromSession,
  clearedCookie,
  isEmailVerified,
  login,
  createWorkspace,
  logout,
  mintPasswordResetToken,
  mintVerificationToken,
  readCookie,
  registerUser,
  resetPassword,
  SESSION_COOKIE,
  sessionCookie,
  startSession,
  switchSessionWorkspace,
  verifyEmailToken,
  workspacesForUser,
} from './auth';
import {
  beginCoinpaySignIn,
  COINPAY_PENDING_COOKIE,
  COINPAY_PENDING_TTL_SECONDS,
  coinpayStatus,
  finishCoinpaySignIn,
  linkCoinpay,
  stateMatches,
  takePendingSignIn,
  unlinkCoinpay,
  userForCoinpay,
  type CoinpaySignInConfig,
} from './coinpay-signin';
import {
  approveDevice,
  deviceActor,
  deviceMayAccess,
  pollDevice,
  presentedDevice,
  revokeDevice,
  startDevice,
  DEVICE_CLIENT,
  DEVICE_GRANT,
} from './cli-device';
import { devicePage } from './cli-device-page';
import { applyCoinpayPass } from './coinpay-pass';
import {
  INVITE_COOKIE,
  REF_COOKIE,
  acceptAtSignup,
  canonicalInvite,
  cleanCode,
  cleanRef,
  createInvite,
  inviteSummary,
  mintCreditCode,
  redeemCreditCode,
  settleInviteBonus,
  type CodeServices,
} from './credit-codes';
import {
  acceptInvitation,
  acceptInvitationForUser,
  inviteMember,
  isInvitableRole,
  listInvitations,
  listInvitationsForUser,
  listMembers,
  previewInvitation,
  removeMember,
  revokeInvitation,
  TeamError,
} from './team';
import {
  DEFAULT_ADDRESS_CAP_PER_WEEK,
  DEFAULT_COOLDOWN_HOURS,
  evaluateAddressLimits,
  evaluatePolicy,
  isExecutable,
  POLICY_VERSION,
  type PolicyRequest,
  type PolicyResult,
} from '@outreachgraph/policy';
import {
  campaignFunnel,
  campaignTerms,
  connectEmailAccount,
  agentForWorkspace,
  blueskyAccountSummary,
  BlueskyAccountError,
  connectBlueskyAccount,
  budgetStatus,
  crawlDedupeKey,
  screenHold,
  type LeadEnrichDeps,
  startContactImport,
  importContactChunk,
  intakeSocialPeople,
  finishContactImport,
  createCadence,
  createRule,
  createResearchGrid,
  disconnectBlueskyAccount,
  deliverBlueskyAction,
  deliverEmailAction,
  emailCardReadiness,
  enrollInCadence,
  readResearchGrid,
  applyUnsubscribe,
  queueTriage,
  recordLinkClick,
  recordEmailOpen,
  runResearchGrid,
  setCadenceStatus,
  setRuleEnabled,
  stopEnrollment,
  disconnectEmailAccount,
  emailAccountSummary,
  leadTimeline,
  loadListeningTargets,
  loadNotifySettings,
  listSenders,
  listMailboxes,
  setWarmupNetwork,
  detectMailbox,
  mailboxDns,
  MailboxDetectError,
  mailerForSend,
  normaliseTargets,
  removeSender,
  scheduleEmailDelivery,
  SenderPoolError,
  updateSender,
  notifyAddress,
  saveListeningTargets,
  workspaceAnalytics,
  EmailAccountError,
  LISTEN_SOURCE_SLUGS,
  audienceReaderFor,
  completeXConnect,
  connectLinkedInSession,
  connectXSession,
  disconnectLinkedInSession,
  disconnectXAccount,
  isPacedNetwork,
  linkedInAccountSummary,
  LinkedInAccountError,
  scheduleSocialDelivery,
  startXConnect,
  xAccountSummary,
  XAccountError,
} from '@outreachgraph/pipeline';
import type {
  FetchLike as ProviderFetchLike,
  HostLookup,
  JobFeed,
  JobReaderOptions,
  WebSearcher,
  XOAuthClient,
} from '@outreachgraph/providers';
import {
  archiveCampaign,
  createCampaignFromIntake,
  IntakeError,
  listCampaigns,
  normaliseBookingUrl,
  renameCampaign,
  saveWorkspaceSettings,
  setCampaignAutopilot,
  setCampaignAutoReply,
  setCampaignLimits,
  setCampaignStatus,
} from './campaigns';
import { BulkProductsError, queueBulkProducts } from './bulk-products';
import { checkMailDomain, type MailResolver } from './mail-domain';
import { loadProductOverview } from './product-overview';
import { confirmShare, recordShare, shareLinksFor, SocialError } from './social';
import { clearManualPosts, isHandoffDecision, listHandoffs, type Handoff } from './handoff';
import { CoinPayClient } from '@outreachgraph/payments';
import {
  billingOverview,
  handleCoinPayWebhook,
  startCreditPurchase,
  BillingError,
} from './billing';
import { createCreditCheckout, creditCheckoutView } from './billing-checkout';
import {
  candidatesForPerson,
  confirmCandidate,
  proposeAddresses,
  readEvents,
  rejectCandidate,
  workflowStatus,
} from '@outreachgraph/pipeline';
import {
  CADENCE_STATUSES,
  PLAYBOOKS,
  validateRule,
  playbookBySlug,
  playbookDurationHours,
  SHARE_TARGETS,
  type ShareNetwork,
} from '@outreachgraph/domain';
import { draftForRecommendation, draftProfile, type TextModel } from '@outreachgraph/ai';
import {
  abResults,
  batchStatus,
  emitWebhookEvent,
  enqueue,
  nichedbDiscoveryStatus,
  nichedbFirstDedupeKey,
  NICHEDB_DEFAULT_COLLECTIONS,
  NICHEDB_DEFAULT_EVERY_MS,
  plannerOverview,
  plannerYear,
  recentListSourceItems,
  runPipeline,
  runPlanner,
  setPlannerEnabled,
  stopNichedbDiscovery,
  variantStats,
  leadBaseStatus,
  pickImportedLeads,
  WEAK_SEO_SCORE,
  updateLeadSource,
  LEAD_IMPORT_DAILY_TOTAL,
} from '@outreachgraph/pipeline';
import {
  GitHubProvider,
  SiteProvider,
  normaliseUrl,
  suggestSubreddits,
  FeedRateLimitError,
} from '@outreachgraph/providers';
import {
  ConsoleMailer,
  invitationEmail,
  monthlyOutreachRetryAt,
  passwordResetEmail,
  SMTP_PRESETS,
  verificationEmail,
  type Mailer,
  outreachEmailQueue,
  type OutreachEmailQueue,
} from '@outreachgraph/email';
import {
  DIRECTORY_CACHE_SECONDS,
  DIRECTORY_DEFAULT_LIMIT,
  DIRECTORY_RATE_LIMIT,
  DIRECTORY_RATE_WINDOW_MS,
  FixedWindowLimiter,
  clientKey,
  listPublicDirectory,
} from './public-directory';
import { ApiError, canApprove, refuseUnattended, type AppEnv, type RequestActor } from './context';
import {
  bearerMayEdit,
  composeProfile,
  decodeCursor,
  encodeCursor,
  listingEntry,
  profileMarks,
  loadSettings,
  overridesFromRequest,
  saveSettings,
  verifiedEmails,
  type BearerClaims,
} from './openprofile';
import * as repo from './repository';
import {
  listProducts,
  loadWorkspaceProfile,
  saveWorkspaceProfile,
  UnknownProductError,
} from './workspace-profile';
import { autogtmRoutes } from './autogtm';
import { importReport, importReportCsv } from './import-report';
import { inboxRoutes } from './inbox';
import { planBillingOverview, startPlanPurchase } from './plan-billing';
import { startTeamInboxCheckout, teamInboxBilling } from './team-inbox-billing';
import { crmRoutes, webhookRoutes } from './webhooks';
import { coinpayRoutes, type CoinPayRouteDeps } from './coinpay-behind';
import { keysRoutes } from './keys';
import { audienceRoutes } from './audience';
import {
  BrainValidationError,
  brainImportSchema,
  exportBrain,
  importBrain,
  validateBrain,
} from './brain';
import { jobPostRoutes } from './job-posts';
import { workflowRoutes } from './workflows';
import { personSiteAuditRoutes, siteAuditForPerson, siteAuditRoutes } from './site-audits';
import { ideaRoutes } from './ideas';
import { leadRoutes } from './buyer-leads';
import { publicBuyerRoutes } from './public-buyers';
import {
  CampaignNotFoundError,
  computeCampaignHubs,
  getCampaignHubs,
} from '@outreachgraph/pipeline';
import { linkPostRoutes } from './link-posts';
import { contentDraftRoutes } from './content-drafts';
import { contentRadarRoutes } from './content-radar';
import { introRoutes } from './intros';
import { calendarRoutes, crmDealRoutes, publicCalendarRoutes } from './crm';
import { syncCrmFromOutreach } from './crm-sync';
import {
  campaignSourceStatus,
  checkCampaignSource,
  normaliseSourceUrl,
  parsePostNetworks,
} from './campaign-source';
import type { LeadMonitor } from '@outreachgraph/pipeline';
import type { FeedSource, TopPostReader } from '@outreachgraph/providers';
import type { ChovyConfig, Fetcher as RedditFetcher } from '@outreachgraph/ideas';
import { mountMcp, mountMcpOauth, type McpDeps } from './mcp-server';
import { clientIp, createThrottles, isQuotedUserAgent, type ThrottleConfig } from './throttle';
import { llmsText, openApiDocument } from './autogtm-docs';
import {
  actorFromApiKey,
  ApiKeyError,
  listApiKeys,
  mintApiKey,
  presentedApiKey,
  revokeApiKey,
} from './api-keys';

/** One paste, one reviewable unit of work. */
const MAX_BULK_URLS = 100;
/** People per social intake request. myna sends a follow list in pages of this size. */
const MAX_SOCIAL_INTAKE = 200;

export interface AppOptions {
  readonly db: Client;
  /**
   * Overrides authentication entirely. Tests use this; production leaves it
   * unset and gets session cookies plus the optional service token below.
   */
  readonly authenticate?: (request: Request) => Promise<RequestActor | undefined>;
  /**
   * Machine credential for internal callers (the worker, scripts). Humans
   * authenticate with a session; this is not a login.
   */
  readonly serviceToken?: string;
  /** Set false for plain-HTTP local development so the cookie still sets. */
  readonly secureCookies?: boolean;
  /**
   * Writes outreach drafts. Omit to run without a language model — every
   * other route works unchanged and drafting returns 503.
   */
  readonly model?: TextModel;
  /**
   * The same chain with a short c0mpute timeout, for calls someone waits on
   * (the public buyer preview). Falls back to `model`.
   */
  readonly interactiveModel?: TextModel;
  /**
   * Supplies GitHub enrichment and activity when adding a prospect. Tests
   * inject a fake; production leaves it unset and gets the real client.
   */
  readonly github?: GitHubProvider;
  /** Reads the customer's own site during onboarding. Tests inject a fake. */
  readonly site?: SiteProvider;
  /** DNS for the invitation mail-domain check. Tests inject a fake. */
  readonly mailResolver?: MailResolver;
  /**
   * Sends account email. Omit to log messages instead of sending them, which
   * is what local development and the test suite do.
   */
  readonly mailer?: Mailer;
  /**
   * The outreach email queue, for writing unsubscribes into its suppression.
   * Defaults to the process-wide one installed at startup; tests pass a fake.
   */
  readonly emailQueue?: Pick<OutreachEmailQueue, 'unsubscribeOneClick' | 'suppress'> | undefined;
  /**
   * Unlocks credentials a workspace has stored for its own mailbox. Without
   * it, connecting one is refused rather than stored in the clear, and any
   * already-stored mailbox reads as disconnected.
   */
  readonly encryptionKey?: SecretVault | undefined;
  /**
   * The server key for OUR webhook secrets (signing secrets we generate,
   * endpoint URLs). Customer credentials never use it: they are sealed per
   * workspace in `encryptionKey` (seal v2).
   */
  readonly webhookKey?: Buffer | undefined;
  /**
   * The X app this deployment connects accounts through (OAuth 2.1). Without
   * it `og connect x` is refused and X cards stay hand-offs.
   */
  readonly xOAuth?: XOAuthClient | undefined;
  /**
   * Sign in with CoinPay (confidential OIDC client). Absent, its routes answer
   * 503 and the sign-in page hides the button.
   */
  readonly coinpaySignIn?: CoinpaySignInConfig | undefined;
  /**
   * Resolves a webhook URL's host for the SSRF check. Tests pass a fake so a
   * route test does not depend on real DNS; production uses the system
   * resolver.
   */
  readonly webhookLookup?: HostLookup | undefined;
  /** The network a CRM token is verified over. Tests pass a fake. */
  readonly crmFetch?: ProviderFetchLike | undefined;
  /** Test seam: the workspace's CoinPay client, so no request leaves the process. */
  readonly coinpayMerchantFor?: CoinPayRouteDeps['merchantFor'];
  /** The network under webhook deliveries (test sends). Tests pass a fake. */
  readonly webhookFetch?: ProviderFetchLike | undefined;
  /**
   * The networks an audience watch is read over: X's API and the public
   * Bluesky AppView. Both are test seams — a route test must not reach either
   * network — and both are left unset in production.
   */
  readonly xFetch?: ProviderFetchLike | undefined;
  readonly blueskyFetch?: ProviderFetchLike | undefined;
  /**
   * Google search for the job-post intake (ValueSERP): postings by keyword,
   * people by company. Absent without a key, which leaves pasting URLs.
   */
  readonly jobSearcher?: WebSearcher | undefined;
  /**
   * Custom workflows' job-board search: the same account with a longer
   * per-query timeout, since a workflow runs in the background and ValueSERP's
   * site: queries routinely take 40-120 s. Falls back to `jobSearcher`.
   */
  readonly workflowSearcher?: WebSearcher | undefined;
  /** Test seam: the workflows' job feeds, keyless public ones by default. */
  readonly jobFeeds?: readonly JobFeed[] | undefined;
  /** Raises the launch radar's GitHub reads from 60 to 5,000 an hour. */
  readonly githubToken?: string | undefined;
  /**
   * Lead enrichment (names from addresses, ValueSERP LinkedIn search, People
   * Data Labs), for the on-demand run a campaign page can start. Absent: the
   * route still fills names from addresses.
   */
  readonly leadEnrichment?: Omit<LeadEnrichDeps, 'db'> | undefined;
  /** Test seam for the job boards and company sites a posting is read from. */
  readonly jobReader?: JobReaderOptions | undefined;
  /**
   * The Idea Generator's Build it: chovy.com's campaign hand-off. Absent
   * without CHOVY_CAMPAIGN_SECRET, which leaves ideas readable but not buildable.
   */
  readonly chovy?: ChovyConfig | undefined;
  /** Test seams for the Idea Generator: chovy.com, and Reddit's mirror/archive. */
  readonly chovyFetch?: typeof fetch | undefined;
  readonly redditFetch?: RedditFetcher | undefined;
  readonly ideaArchiveGapMs?: number | undefined;
  /** Test seam for buyer-lead monitors: the sources a monitor reads. */
  readonly leadSources?: ((monitor: LeadMonitor) => readonly FeedSource[]) | undefined;
  /** Buyer leads' web source (ValueSERP with a longer timeout). Defaults to jobSearcher. */
  readonly leadSearcher?: WebSearcher | undefined;
  /** Test seams for posts from a link: the network a page is read over, and its DNS. */
  readonly linkFetch?: ProviderFetchLike | undefined;
  readonly linkLookup?: HostLookup | undefined;
  /** Test seam for the Content Radar: the reader of public top posts. */
  readonly radarReader?: TopPostReader | undefined;
  /** Overrides for the abuse throttles (`./throttle`); tests shrink them. */
  readonly throttles?: ThrottleConfig | undefined;
  /**
   * Suggests the communities a campaign should listen to.
   *
   * Injected so the suggestion route is testable without reaching Reddit, and
   * so a deployment with its own registered OAuth app can pass a token.
   */
  readonly suggestSubreddits?: typeof suggestSubreddits;
  /** Public origin, used to build links that land in someone's inbox. */
  readonly appUrl?: string;
  /**
   * The workspace whose connected mailbox sends member notifications (intro
   * matches, requests, acceptances). Unset: they go to the log.
   */
  readonly systemMailWorkspaceId?: string;
  /** OG_UNATTENDED_KEY (32 bytes, base64): enables keys that unlock themselves. */
  readonly unattendedKey?: string | undefined;
  /**
   * Credit codes and invites (@profullstack/redeem-credits, @profullstack/affiliates).
   * Unset, the routes answer 503 and signup/verification skip invites.
   */
  readonly codes?: CodeServices;
  /**
   * Throttles the keyless public directory. Tests inject a small one;
   * production leaves it unset and gets sixty requests a minute per caller.
   */
  readonly publicDirectoryLimiter?: FixedWindowLimiter;
  /**
   * Sells credit packs over CoinPayPortal. Omit and the billing routes answer
   * 503 rather than 500 — a deployment without payment credentials is a
   * perfectly good deployment, it just cannot take money.
   */
  readonly coinpay?: CoinPayClient;
  /** Public origin of *this* API, so CoinPayPortal knows where to call back. */
  readonly apiUrl?: string;
  /**
   * Verifies an OpenAccess bearer (openaccess.logicsrc.com) and returns its
   * claims, or undefined for a token that is not one. Tests inject a stub;
   * production verifies against the hub's published keys.
   */
  readonly verifyBearer?: (token: string) => Promise<BearerClaims | undefined>;
  readonly version?: string;
  readonly commitHash?: string;
}

const STARTED_AT = Date.now();

/**
 * How many cards one bulk approval will attempt.
 *
 * Bounded because the work is sequential and an email approval puts a message
 * on the wire through somebody's SMTP server — an unbounded loop over a queue
 * of thousands is a request that runs for an hour and a client that gave up on
 * it long ago. The response says whether more remain, so clearing a large queue
 * is several presses rather than one that times out halfway and leaves nobody
 * sure what was sent.
 */
const BULK_APPROVE_MAX = 200;

/**
 * How far one bulk-approve call may read past held cards, in rows and in time.
 * Every card is a full policy recheck (about a second against production), so
 * the clock is the limit that matters; the row cap is a backstop.
 */
const BULK_APPROVE_SCAN_MAX = 2_000;
const BULK_APPROVE_TIME_BUDGET_MS = 90_000;

/**
 * Rows accepted in one import chunk.
 *
 * Small enough that a chunk is a fast request and a retry is cheap, large
 * enough that seventeen thousand rows is thirty-four calls rather than a
 * thousand. Each row does its own inserts, so this is the ceiling on how long
 * one request can hold a connection.
 */
const IMPORT_CHUNK_MAX = 500;

/** Groups refusals by gate, keeping the first reason as the example. */
/**
 * Escapes text destined for an HTML page.
 *
 * The only untrusted value on the opt-out page is the address itself, which
 * came from a crawled site and is therefore attacker-influenced. It is
 * rendered back to whoever clicked, so it goes through here.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function tallyHold(
  holds: Map<string, { reason: string; count: number }>,
  gate: string | undefined,
  reason: string,
): void {
  const key = gate ?? 'unknown';
  const existing = holds.get(key);

  if (existing) existing.count += 1;
  else holds.set(key, { reason, count: 1 });
}

export function createApp(options: AppOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', cors());

  // ------------------------------------------------------------------ root
  // An API with no route at `/` answers the front door with a 404, which reads
  // as "the deployment is broken" to anybody who pastes the hostname into a
  // browser — including us. This says what is running and where to go instead.
  app.get('/', (c) =>
    c.json({
      service: 'api',
      name: 'outreachgraph',
      version: options.version ?? '0.20.0',
      ...(options.commitHash ? { commitHash: options.commitHash } : {}),
      docs: 'https://github.com/profullstack/outreachgraph',
      endpoints: {
        health: '/health/live',
        ready: '/health/ready',
        api: '/api/v1',
      },
    }),
  );

  // ------------------------------------------------------- tracked links
  /**
   * Where a link in an outbound email actually goes.
   *
   * Deliberately mounted on `app` rather than under the authenticated
   * `/api/v1`: the person following it is a prospect reading their mail, and
   * they have no session and never will.
   *
   * The destination is read from the row and never from the request. A
   * redirect that took its target from a query parameter would be an open
   * redirect on our own sending domain, which is a phishing primitive — and
   * one we would be handing to anyone who noticed, on a domain whose whole
   * value is that mail from it gets delivered.
   *
   * Recording never blocks the redirect. Somebody clicked a link in an email
   * they were sent, and a database problem on our side is not a reason to
   * leave them looking at an error page.
   */
  // ------------------------------------------------------------- opt-out
  //
  // Unauthenticated on purpose, and it has to be: the person clicking is the
  // recipient of a cold email and has no account here. The token is the whole
  // credential, which is why it is random and single-purpose.

  const optOutPage = (message: string): string =>
    `<!doctype html><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>Unsubscribe</title>` +
    `<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
    `<p>${message}</p></body>`;

  // The same opt-out, written into the email queue's suppression too, which
  // every mailbox's worker checks right before it sends. A queue that is off
  // or unreachable never turns an opt-out into an error: the workspace
  // suppression above already stops every later send at the policy gate.
  const queueFor = () => options.emailQueue ?? outreachEmailQueue();
  const suppressInQueue = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      console.error(
        `email-queue: unsubscribe not recorded in the queue: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  // RFC 8058 one-click. A mail client POSTs this without a human seeing it,
  // with the body `List-Unsubscribe=One-Click`, so it must act and return 200
  // rather than render anything: no login, no confirmation page. 200 also for
  // an unknown token, so the endpoint cannot be used to probe addresses.
  app.post('/u/:token', async (c) => {
    const token = c.req.param('token');
    const body = await c.req.text().catch(() => '');
    const result = await applyUnsubscribe(options.db, token);
    const queue = queueFor();
    if (result && queue) {
      await suppressInQueue(async () => {
        const oneClick = await queue.unsubscribeOneClick(token, body, async () => result.address);
        // A POST without the one-click body is still somebody asking to stop.
        if (!oneClick.ok) await queue.suppress(result.address, 'unsubscribe', 'link');
      });
    }
    return c.text(result ? 'unsubscribed' : 'ok', 200);
  });

  app.get('/u/:token', async (c) => {
    const result = await applyUnsubscribe(options.db, c.req.param('token'));
    const queue = queueFor();
    if (result && queue) {
      await suppressInQueue(() => queue.suppress(result.address, 'unsubscribe', 'link'));
    }

    if (!result) {
      return c.html(
        optOutPage('This unsubscribe link is not valid. It may be from a very old message.'),
        404,
      );
    }

    if (result.alreadyDone) {
      return c.html(
        optOutPage(
          `<strong>${escapeHtml(result.address)}</strong> is already unsubscribed. No further messages will be sent.`,
        ),
      );
    }

    // Naming the mailbox rather than the person is deliberate: for a shared
    // inbox the honest statement is that we have stopped writing to the
    // address, which covers colleagues the reader never knew we had resolved.
    const extra =
      result.peopleSuppressed > 1
        ? ` This covers all ${result.peopleSuppressed} contacts we had for that address.`
        : '';

    return c.html(
      optOutPage(
        `Done. <strong>${escapeHtml(result.address)}</strong> has been unsubscribed and no further messages will be sent.${extra}`,
      ),
    );
  });

  app.get('/t/:token', async (c) => {
    const token = c.req.param('token');

    let click: Awaited<ReturnType<typeof recordLinkClick>>;
    try {
      click = await recordLinkClick(options.db, {
        token,
        userAgent: c.req.header('user-agent'),
      });
    } catch {
      return c.text('This link could not be opened.', 404);
    }

    if (!click) return c.text('This link has expired or does not exist.', 404);

    // 302 rather than 301: a permanent redirect would be cached by the
    // browser and every later click would never reach us, so a prospect who
    // returns to the message next week would be invisible.
    return c.redirect(click.targetUrl, 302);
  });

  // The open pixel. Always answers with the image, known token or not: a
  // broken-image icon in somebody's mail client is our failure made visible
  // to them, and a 404 would also tell anybody probing which tokens exist.
  app.get('/o/:file', async (c) => {
    const token = c.req.param('file').replace(/\.gif$/i, '');

    try {
      await recordEmailOpen(options.db, { token, userAgent: c.req.header('user-agent') });
    } catch {
      // Fall through to the image. A lost open is not worth a broken message.
    }

    return new Response(PIXEL_GIF, {
      headers: {
        'content-type': 'image/gif',
        // Every fetch has to reach us for a second open to be seen at all.
        'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
        'content-length': String(PIXEL_GIF.byteLength),
      },
    });
  });

  // ---------------------------------------------------------------- health
  // Two endpoints: liveness never touches the database so a database blip
  // cannot cause Railway to kill a healthy process; readiness does.
  app.get('/health/live', (c) =>
    c.json({
      status: 'ok' as const,
      service: 'api',
      version: options.version ?? '0.20.0',
      ...(options.commitHash ? { commitHash: options.commitHash } : {}),
      uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    }),
  );

  app.get('/health/ready', async (c) => {
    try {
      await options.db.execute('SELECT 1');
      return c.json({ status: 'ok' as const, service: 'api', database: 'reachable' });
    } catch (error) {
      return c.json(
        {
          status: 'error' as const,
          service: 'api',
          database: error instanceof Error ? error.message : 'unreachable',
        },
        503,
      );
    }
  });

  const secure = options.secureCookies ?? true;
  // The account holder's signup profile (@profullstack/profile), user_profiles.
  const profiles = createProfileStore(options.db);

  /**
   * Requests the MCP server made to this app in process, and who for. Keyed by
   * the request object itself, so nothing arriving over the network can be in
   * here.
   */
  const dispatched = new WeakMap<Request, RequestActor>();

  /**
   * Resolves the caller: a session cookie for humans, or the service token for
   * internal machine callers. Injected `authenticate` wins, which is how tests
   * drive the app without minting sessions.
   */
  const resolveActor = async (request: Request): Promise<RequestActor | undefined> => {
    const inProcess = dispatched.get(request);
    if (inProcess) return inProcess;

    if (options.authenticate) return options.authenticate(request);

    const cookie = readCookie(request.headers.get('cookie'), SESSION_COOKIE);
    if (cookie) {
      const actor = await actorFromSession(options.db, cookie);
      if (actor) return { ...actor, credential: 'session' };
    }

    const device = presentedDevice(request);
    if (device) {
      if (!deviceMayAccess(request)) return undefined;
      return deviceActor(options.db, device);
    }

    // A workspace key: `X-API-Key` or a bearer that looks like one. Scoped by
    // the row it hashes to, so it needs no headers naming a workspace.
    const apiKey = presentedApiKey(request);
    if (apiKey) {
      const actor = await actorFromApiKey(options.db, apiKey);
      if (actor) return actor;
    }

    // Machine path. Requires explicit scope headers because a service token
    // has no session and therefore no implied workspace.
    const header = request.headers.get('authorization');
    if (options.serviceToken && header?.startsWith('Bearer ')) {
      const presented = header.slice('Bearer '.length);
      // Length-independent comparison; both sides are fixed-length hex.
      if (timingSafeEqual(presented, options.serviceToken)) {
        const workspaceId = request.headers.get('x-workspace-id');
        const organizationId = request.headers.get('x-organization-id');
        if (workspaceId && organizationId) {
          return {
            userId: request.headers.get('x-user-id') ?? 'usr_service',
            workspaceId,
            organizationId,
            role: 'owner',
            credential: 'service',
          };
        }
      }
    }

    return undefined;
  };

  /** The audit line for an opened credit purchase, from either checkout route. */
  const auditCheckoutStarted = async (
    actor: RequestActor,
    result: Awaited<ReturnType<typeof startCreditPurchase>>,
  ): Promise<void> => {
    await repo.audit(options.db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'billing.checkout_started',
      entityKind: 'credit_purchase',
      entityId: result.purchaseId,
      detail: { packId: result.pack.id, credits: result.pack.credits },
    });
  };

  /**
   * The /checkout page's form (@profullstack/checkout). It opens the payment
   * through `startCreditPurchase`, like the JSON route below it.
   */
  const creditCheckout = createCreditCheckout({
    db: options.db,
    coinpay: options.coinpay,
    appUrl: options.appUrl ?? 'https://outreachgraph.com',
    ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
    resolveActor,
    started: auditCheckoutStarted,
  });

  /**
   * Mints a token and mails the link.
   *
   * A send failure never fails the request that triggered it: an account that
   * exists and can sign in, with a resend button one tap away, beats a 500
   * that loses the password the user just chose. The failure is audited so it
   * is visible rather than silent.
   */
  const sendVerification = async (userId: string, email: string): Promise<void> => {
    const minted = await mintVerificationToken(options.db, userId, email);
    const link = `${options.appUrl ?? 'http://localhost:8080'}/verify?token=${minted.token}`;

    try {
      await (options.mailer ?? new ConsoleMailer()).send(verificationEmail(email, link));
    } catch (error) {
      await repo.audit(options.db, {
        actorKind: 'system',
        eventType: 'email.send_failed',
        entityKind: 'user',
        entityId: userId,
        detail: { kind: 'verification', message: String(error) },
      });
    }
  };

  const api = new Hono<AppEnv>();

  // ------------------------------------------------------------------- auth
  // These sit before the auth guard, since they are how you get a session.
  const auth = new Hono<AppEnv>();
  const throttles = createThrottles(options.throttles);

  /**
   * The first thing every public, mail-sending auth route does: refuse the
   * known bot signature, then count the attempt against the caller's address.
   */
  async function guardPublic(request: Request, name: 'register' | 'forgotByIp' | 'login') {
    if (isQuotedUserAgent(request)) {
      throw new ApiError(403, 'forbidden', 'request refused');
    }
    await throttles.take(name, clientIp(request));
  }

  auth.post('/register', async (c) => {
    await guardPublic(c.req.raw, 'register');
    const body = await parseBody(c.req.raw, registerSchema);

    // The signup profile is checked before the account exists, so a refused
    // form leaves nothing half-made. `details.fields` maps field to message.
    const check = validateProfile(body);
    if (!check.ok) {
      const first = Object.values(check.errors)[0] ?? 'check the highlighted fields';
      throw ApiError.badRequest(first, { fields: check.errors });
    }
    const name =
      body.name?.trim() ||
      [check.profile.first_name, check.profile.last_name].filter(Boolean).join(' ') ||
      undefined;
    const result = await registerUser(options.db, { ...body, name });

    // A failed profile write never fails the signup: the account exists and
    // the fields can be filled in from Settings.
    try {
      await saveSignupProfile(profiles, result.userId, body, { email: body.email });
    } catch (error) {
      console.error('signup profile save failed', error);
    }

    // Registering logs you straight in; a signup that then demands a login is
    // just a worse signup. Verification gates outbound actions, not access —
    // someone should be able to look around while the mail is in flight.
    const session = await login(options.db, body.email, body.password, c.req.header('user-agent'));

    // An invite (from the form or the /i/<code> cookie) and a ?ref= are
    // recorded against the new account now, server side, so the bonus is still
    // paid when the verification mail is opened on another device. The bonus
    // itself waits for that confirmation (settleInviteBonus in /verify).
    if (options.codes) {
      const cookies = c.req.header('cookie') ?? null;
      await acceptAtSignup(options.codes, {
        userId: result.userId,
        invite: canonicalInvite(body.invite ?? readCookie(cookies, INVITE_COOKIE)),
        ref: cleanRef(body.ref ?? readCookie(cookies, REF_COOKIE)),
      });
    }
    await sendVerification(result.userId, body.email);

    c.header('set-cookie', sessionCookie(session.token, session.expiresAt, secure));
    if (options.codes) {
      c.header('set-cookie', `${INVITE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`, {
        append: true,
      });
    }
    return c.json({ userId: result.userId, workspaceId: result.workspaceId }, 201);
  });

  /**
   * Confirms an address from the emailed link.
   *
   * Unauthenticated on purpose: the link is often opened in a different
   * browser from the one that signed up, and requiring a session there would
   * strand people on a login screen holding a valid token.
   */
  auth.post('/verify', async (c) => {
    const body = safeJson(await c.req.raw.text());
    const result = await verifyEmailToken(options.db, String(body.token ?? ''));

    // A confirmed address is what an accepted invite's bonus waits for. A
    // failure here never fails the verification; the next one retries it.
    if (options.codes) {
      try {
        await settleInviteBonus(options.db, options.codes, result.userId);
      } catch (error) {
        console.error('invite bonus failed', error);
      }
    }
    return c.json({ verified: true, email: result.email });
  });

  auth.post('/verify/resend', async (c) => {
    const actor = await resolveActor(c.req.raw);
    if (!actor) throw ApiError.unauthorized();
    await throttles.take('verifyResend', actor.userId);

    const user = await queryOne<{ email: string; email_verified_at: string | null }>(
      options.db,
      'SELECT email, email_verified_at FROM users WHERE id = ?',
      [actor.userId],
    );
    if (!user) throw ApiError.unauthorized();
    if (user.email_verified_at) return c.json({ sent: false, reason: 'already_verified' });

    await sendVerification(actor.userId, user.email);
    return c.json({ sent: true });
  });

  auth.post('/login', async (c) => {
    await guardPublic(c.req.raw, 'login');
    const body = await parseBody(c.req.raw, loginSchema);
    const session = await login(options.db, body.email, body.password, c.req.header('user-agent'));

    c.header('set-cookie', sessionCookie(session.token, session.expiresAt, secure));
    return c.json({ userId: session.actor.userId, workspaceId: session.actor.workspaceId });
  });

  /**
   * What an invitation link says before anybody signs in.
   *
   * Necessarily unauthenticated: the whole point is that the recipient may not
   * have an account yet, and a link that 401s before it can explain itself is
   * one that reads as broken. It answers 404 for a token that is unknown,
   * spent, withdrawn or expired — the four are not distinguished, because a
   * caller who does not hold a valid token has no business learning which of
   * those it is.
   */
  auth.get('/invitations/:token', async (c) => {
    const preview = await previewInvitation(options.db, c.req.param('token'));
    if (!preview) throw ApiError.notFound('invitation');
    return c.json({ invitation: preview });
  });

  /**
   * Asks for a reset link.
   *
   * Always answers `{ sent: true }`, whatever happened. An endpoint that says
   * "no such account" is an account-enumeration oracle wearing a helpful face,
   * and this one is unauthenticated and public. The mailer failing is likewise
   * invisible to the caller and audited instead, so a broken SMTP credential
   * does not become a way to probe which addresses are registered.
   */
  auth.post('/password/forgot', async (c) => {
    await guardPublic(c.req.raw, 'forgotByIp');
    const body = await parseBody(c.req.raw, forgotPasswordSchema);
    // Keyed on the target too: rotating addresses must not buy a stranger
    // a fourth reset mail this hour.
    await throttles.take('forgotByEmail', body.email.trim().toLowerCase());
    const minted = await mintPasswordResetToken(options.db, body.email);

    if (minted) {
      const link = `${options.appUrl ?? 'http://localhost:8080'}/reset?token=${minted.token}`;
      try {
        await (options.mailer ?? new ConsoleMailer()).send(passwordResetEmail(minted.email, link));
      } catch (error) {
        await repo.audit(options.db, {
          actorKind: 'system',
          eventType: 'email.send_failed',
          entityKind: 'user',
          entityId: minted.userId,
          detail: { kind: 'password_reset', message: String(error) },
        });
      }
    }

    return c.json({ sent: true });
  });

  /**
   * Completes a reset from the emailed link.
   *
   * Unauthenticated, like `/verify`, because the link is usually opened in
   * whichever browser the mail app hands it to — and by definition the person
   * using it cannot sign in. It does not mint a session: every session for the
   * user was just deleted, and sending them through the login screen with the
   * password they chose thirty seconds ago proves it took.
   */
  auth.post('/password/reset', async (c) => {
    const body = await parseBody(c.req.raw, resetPasswordSchema);
    const result = await resetPassword(options.db, body.token, body.password);

    await repo.audit(options.db, {
      actorKind: 'user',
      actorId: result.userId,
      eventType: 'auth.password_reset',
      entityKind: 'user',
      entityId: result.userId,
      detail: { email: result.email },
    });

    c.header('set-cookie', clearedCookie(secure));
    return c.json({ reset: true, email: result.email });
  });

  auth.post('/logout', async (c) => {
    const cookie = readCookie(c.req.header('cookie') ?? null, SESSION_COOKIE);
    if (cookie) await logout(options.db, cookie);

    c.header('set-cookie', clearedCookie(secure));
    return c.json({ ok: true });
  });

  auth.get('/me', async (c) => {
    const actor = await resolveActor(c.req.raw);
    if (!actor) throw ApiError.unauthorized();

    const user = await queryOne<{
      id: string;
      email: string;
      name: string | null;
      email_verified_at: string | null;
    }>(options.db, 'SELECT id, email, name, email_verified_at FROM users WHERE id = ?', [
      actor.userId,
    ]);

    return c.json({
      user: user ?? { id: actor.userId, email: null, name: null },
      emailVerified: Boolean(user?.email_verified_at),
      workspaceId: actor.workspaceId,
      organizationId: actor.organizationId,
      role: actor.role,
      workspaces: await workspacesForUser(options.db, actor.userId),
    });
  });

  api.route('/auth', auth);

  // GET/PUT/PATCH /api/v1/me/profile: the signed-in person's own profile. Above
  // the session guard because the handlers answer 401 themselves, and only a
  // browser session counts: it is a person's details, not a workspace's.
  mountProfileRoutes(api, {
    path: '/me/profile',
    store: profiles,
    getUser: async (request: Request) => {
      const actor = await resolveActor(request);
      if (!actor || actor.credential !== 'session') return null;
      const user = await queryOne<{ email: string }>(
        options.db,
        'SELECT email FROM users WHERE id = ?',
        [actor.userId],
      );
      return { id: actor.userId, email: user?.email ?? null };
    },
  });

  /**
   * CoinPayPortal telling us a payment moved.
   *
   * Unauthenticated by necessity — the caller is a payment processor, not a
   * user — and therefore authenticated by signature instead. It sits above the
   * session guard for that reason, and reads the **raw** body: the HMAC is
   * over the bytes that arrived, and `c.req.json()` would hand back an object
   * whose re-serialisation has different whitespace and key order.
   *
   * Answers 200 to anything it understood, including a duplicate delivery and
   * a payment belonging to somebody else's product on the same business
   * account. A webhook that 500s on "already handled" earns a retry storm.
   *
   * The path is `/api/v1/coinpay/callback` because that is what is registered
   * on the CoinPayPortal side. It is configuration held by somebody else, so
   * moving it silently breaks payments that have already been taken — the
   * failure arrives as credits that never appear, long after the deploy.
   */
  /**
   * Where X sends the browser back after the member approves (OAuth 2.1).
   *
   * Above the session guard because the request comes from X's redirect, not
   * from a signed-in page; the single-use `state` is what ties it to the
   * workspace that started it. The path follows the house shape,
   * `/api/v1/<provider>/oauth/callback`, and must match the X app's
   * registered callback exactly.
   */
  api.get('/x/oauth/callback', async (c) => {
    const page = (title: string, detail: string, status: 200 | 400 | 503) =>
      c.html(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
          `<title>${title}</title><body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
          `<h1 style="font-size:1.25rem">${title}</h1><p>${detail}</p></body>`,
        status,
      );

    if (!options.xOAuth || !options.encryptionKey) {
      return page('X is not configured here', 'This deployment has no X app.', 503);
    }

    const error = c.req.query('error');
    if (error)
      return page(
        'X sign-in was cancelled',
        'Nothing was connected. Run og connect x to try again.',
        400,
      );

    const state = c.req.query('state') ?? '';
    const code = c.req.query('code') ?? '';
    if (!state || !code) return page('X sign-in failed', 'The link from X was incomplete.', 400);

    try {
      const connected = await completeXConnect(options.db, {
        state,
        code,
        oauth: options.xOAuth,
        encryptionKey: options.encryptionKey,
      });
      await repo.audit(options.db, {
        workspaceId: connected.workspaceId,
        actorKind: 'system',
        actorId: 'x_oauth',
        eventType: 'integration.connected',
        entityKind: 'workspace',
        entityId: connected.workspaceId,
        detail: { network: 'x', username: connected.username },
      });
      return page(
        `Connected @${escapeHtml(connected.username)}`,
        'You can close this tab. The terminal will pick it up.',
        200,
      );
    } catch (err) {
      const detail = err instanceof XAccountError ? err.message : 'X did not accept the sign-in.';
      return page('X sign-in failed', escapeHtml(detail), 400);
    }
  });

  api.post('/coinpay/callback', async (c) => {
    if (!options.coinpay) {
      throw new ApiError(503, 'payments_unconfigured', 'This deployment cannot take payments.');
    }

    const rawBody = await c.req.raw.text();

    try {
      const result = await handleCoinPayWebhook(options.db, options.coinpay, {
        rawBody,
        signature:
          c.req.header('x-webhook-signature') ?? c.req.header('x-coinpay-signature') ?? null,
      });

      await repo.audit(options.db, {
        actorKind: 'system',
        eventType: 'billing.webhook',
        entityKind: 'credit_purchase',
        detail: { handled: result.handled, credited: result.credited, detail: result.detail },
      });

      return c.json(result);
    } catch (error) {
      if (error instanceof BillingError) {
        // A bad signature is audited rather than only refused. It is the one
        // event here that might be somebody probing for free credits.
        await repo.audit(options.db, {
          actorKind: 'system',
          eventType: 'billing.webhook_rejected',
          entityKind: 'credit_purchase',
          detail: { message: error.message },
        });

        throw new ApiError(error.status, 'webhook_rejected', error.message);
      }

      throw error;
    }
  });

  // ------------------------------------------------------- openprofiles
  //
  // A person's OpenProfile.md is public only when somebody switched it on,
  // and then it is public to everyone: a directory such as nichedb.dev reads
  // the listing and the files with no key. Until then the file is served to
  // the workspace that holds the person, and to nobody else, with a 404 that
  // says nothing about whether the person exists. Both routes sit above the
  // authentication gate for that reason; each decides for itself.

  const origin = (options.apiUrl ?? 'https://outreachgraph.com').replace(/\/+$/, '');
  const PUBLIC_HEADERS = {
    'content-type': 'text/markdown; charset=utf-8',
    'cache-control': 'public, max-age=3600',
    'access-control-allow-origin': '*',
  } as const;

  const publicPerson = async (db: Client, personId: string) =>
    queryOne<{ id: string }>(
      db,
      `SELECT p.id FROM people p JOIN openprofile_settings s ON s.person_id = p.id
        WHERE p.id = ? AND p.status = 'active' AND s.public = 1`,
      [personId],
    );

  const heldPerson = async (db: Client, personId: string, workspaceId: string) =>
    queryOne<{ person_id: string }>(
      db,
      `SELECT cp.person_id FROM campaign_people cp JOIN people p ON p.id = cp.person_id
        WHERE cp.person_id = ? AND cp.workspace_id = ? AND p.status != 'deleted' LIMIT 1`,
      [personId, workspaceId],
    );

  const generatedProfile = async (db: Client, personId: string) =>
    queryOne<{ markdown: string; generated_at: string; published_url: string | null }>(
      db,
      'SELECT markdown, generated_at, published_url FROM openprofiles WHERE person_id = ?',
      [personId],
    );

  /** Every public profile, newest change first, for a directory to pull. */
  api.get('/openprofiles', async (c) => {
    const db = options.db;
    const limit = Math.min(500, Math.max(1, Number(c.req.query('limit') ?? 100) || 100));
    const since = c.req.query('since');
    const cursor = decodeCursor(c.req.query('cursor'));

    const rows = await queryAll<{
      person_id: string;
      markdown: string;
      overrides_json: string;
      updated_at: string;
      generated_at: string;
    }>(
      db,
      `SELECT s.person_id, o.markdown, s.overrides_json,
              MAX(s.updated_at, o.generated_at) AS updated_at, o.generated_at
         FROM openprofile_settings s
         JOIN people p ON p.id = s.person_id AND p.status = 'active'
         JOIN openprofiles o ON o.person_id = s.person_id
        WHERE s.public = 1
          AND (CAST(? AS TEXT) IS NULL OR MAX(s.updated_at, o.generated_at) >= ?)
          AND (CAST(? AS TEXT) IS NULL OR MAX(s.updated_at, o.generated_at) < ?
               OR (MAX(s.updated_at, o.generated_at) = ? AND s.person_id > ?))
        ORDER BY updated_at DESC, s.person_id ASC
        LIMIT ?`,
      [
        since ?? null,
        since ?? null,
        cursor?.updatedAt ?? null,
        cursor?.updatedAt ?? null,
        cursor?.updatedAt ?? null,
        cursor?.personId ?? null,
        limit + 1,
      ],
    );

    const page = rows.slice(0, limit);
    const openprofiles = page.map((row) => {
      const settings = { overrides: JSON.parse(row.overrides_json || '{}') };
      const { doc } = composeProfile(row.markdown, settings.overrides, 'public');
      return listingEntry(doc, row.person_id, row.updated_at, origin);
    });
    const last = page[page.length - 1];
    const next = rows.length > limit && last ? encodeCursor(last.updated_at, last.person_id) : null;

    return c.json({ openprofiles, next }, 200, {
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=300',
    });
  });

  /**
   * The OpenProfile.md OutreachGraph assembled for a person, with the
   * owner's corrections over it. Public when switched on; otherwise served to
   * a workspace that holds the person, and 404 to everyone else.
   */
  api.get('/people/:id/openprofile.md', async (c) => {
    const db = options.db;
    const personId = c.req.param('id');

    const profile = await generatedProfile(db, personId);
    const isPublic = profile ? await publicPerson(db, personId) : undefined;

    if (isPublic && profile) {
      const settings = await loadSettings(db, personId);
      const { markdown } = composeProfile(profile.markdown, settings.overrides, 'public');
      return c.body(markdown, 200, {
        ...PUBLIC_HEADERS,
        'last-modified': new Date(settings.updatedAt ?? profile.generated_at).toUTCString(),
        ...(profile.published_url ? { link: `<${profile.published_url}>; rel="canonical"` } : {}),
      });
    }

    const actor = await resolveActor(c.req.raw);
    const held = actor ? await heldPerson(db, personId, actor.workspaceId) : undefined;
    if (!held) throw ApiError.notFound('person');
    if (!profile) throw ApiError.notFound('openprofile');

    const settings = await loadSettings(db, personId);
    const { markdown } = composeProfile(profile.markdown, settings.overrides, 'private');
    return c.body(markdown, 200, {
      'content-type': 'text/markdown; charset=utf-8',
      'last-modified': new Date(settings.updatedAt ?? profile.generated_at).toUTCString(),
      ...(profile.published_url ? { link: `<${profile.published_url}>; rel="canonical"` } : {}),
    });
  });

  /**
   * Correct the profile. The operator may, as with every other write about a
   * person; so may the person, carrying an OpenAccess bearer with the
   * `openprofile:edit` scope that is provably theirs. A Markdown body is the
   * whole file; a JSON body is a partial overlay, and may also flip `public`
   * and set `handle`.
   */
  api.put('/people/:id/openprofile', async (c) => {
    const db = options.db;
    const personId = c.req.param('id');
    const stamp = now();

    const actor = await resolveActor(c.req.raw);
    let editor:
      { kind: 'operator'; userId: string } | { kind: 'subject'; method: 'email' | 'profile' };
    if (actor) {
      if (!(await heldPerson(db, personId, actor.workspaceId))) throw ApiError.notFound('person');
      if (!canApprove(actor)) throw ApiError.forbidden('editing a profile');
      editor = { kind: 'operator', userId: actor.userId };
    } else {
      const header = c.req.header('authorization') ?? '';
      const token = /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
      const claims = token && options.verifyBearer ? await options.verifyBearer(token) : undefined;
      if (!claims) throw ApiError.unauthorized();
      const person = await queryOne<{ id: string }>(
        db,
        "SELECT id FROM people WHERE id = ? AND status != 'deleted'",
        [personId],
      );
      if (!person) throw ApiError.notFound('person');
      const profile = await generatedProfile(db, personId);
      const verdict = bearerMayEdit(claims, {
        emails: await verifiedEmails(db, personId),
        publishedUrl: profile?.published_url ?? null,
      });
      if (!verdict.ok) throw ApiError.forbidden(verdict.reason);
      editor = { kind: 'subject', method: verdict.method };
    }

    const profile = await generatedProfile(db, personId);
    if (!profile) throw ApiError.notFound('openprofile');
    const stored = await loadSettings(db, personId);

    const contentType = c.req.header('content-type') ?? null;
    let body: string | Record<string, unknown>;
    if (/application\/json/i.test(contentType ?? '')) {
      const parsed: unknown = await c.req.json().catch(() => undefined);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw ApiError.badRequest('expected a JSON object or a text/markdown body');
      body = parsed as Record<string, unknown>;
      const known = [
        'markdown',
        'name',
        'headline',
        'prose',
        'identity',
        'sections',
        'public',
        'handle',
      ];
      const overlay = body;
      if (!known.some((key) => overlay[key] !== undefined))
        throw ApiError.badRequest(
          'nothing to change: send markdown, identity, headline, sections, public or handle',
        );
    } else {
      body = await c.req.text();
      if (!body.trim()) throw ApiError.badRequest('an empty body corrects nothing');
    }

    const overrides = overridesFromRequest(contentType, body, profile.markdown, stored.overrides);
    const patch: Parameters<typeof saveSettings>[2] = { overrides };
    if (typeof body === 'object') {
      if (typeof body.public === 'boolean') (patch as { public?: boolean }).public = body.public;
      if (typeof body.handle === 'string' || body.handle === null) {
        const handle = body.handle?.trim().replace(/^@/, '').toLowerCase() || null;
        if (handle && !/^[a-z0-9][a-z0-9._-]{1,62}$/.test(handle))
          throw ApiError.badRequest(
            'a handle is 2 to 63 letters, digits, dots, dashes or underscores',
          );
        (patch as { handle?: string | null }).handle = handle;
      }
    }
    // The first edit by the person themselves is their claim; the operator's
    // edit claims nothing on their behalf.
    if (editor.kind === 'subject' && !stored.claimedAt)
      (
        patch as { claim?: { userId: string | null; method: 'email' | 'profile' | 'operator' } }
      ).claim = { userId: null, method: editor.method };

    const saved = await saveSettings(db, personId, patch, stamp);
    const { doc, markdown } = composeProfile(
      profile.markdown,
      saved.overrides,
      editor.kind === 'subject' || saved.public ? 'public' : 'private',
    );

    if (editor.kind === 'operator' && actor) {
      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'openprofile.edited',
        entityKind: 'person',
        entityId: personId,
        detail: { sections: Object.keys(saved.overrides.sections ?? {}), public: saved.public },
      });
    }

    return c.json({
      markdown,
      updatedAt: saved.updatedAt,
      public: saved.public,
      handle: saved.handle,
      editedBy: editor.kind,
      ...profileMarks(doc),
    });
  });

  /**
   * The public directory: companies, sites and self-published people, keyless.
   *
   * Sits above the session guard because it is meant for readers with no
   * account -- the nichedb.dev directory is the first. What it may say is
   * decided in `public-directory.ts`, in one query, and nothing here adds a
   * field to it. The page is cacheable by anyone for five minutes, and a
   * caller is throttled per address so a runaway loop cannot turn a cheap read
   * into a load; a reader walking the whole directory needs a handful of
   * requests, not sixty a minute.
   *
   * Paging is by `since` and an opaque `cursor`, ascending by update time, so
   * a reader can resume from where it stopped and pick up what changed since.
   */
  const directoryLimiter =
    options.publicDirectoryLimiter ??
    new FixedWindowLimiter(DIRECTORY_RATE_LIMIT, DIRECTORY_RATE_WINDOW_MS);

  api.get('/public/directory', async (c) => {
    const verdict = directoryLimiter.take(clientKey(c.req.raw));
    c.header('x-ratelimit-remaining', String(verdict.remaining));
    if (!verdict.allowed) {
      c.header('retry-after', String(verdict.retryAfterSeconds));
      throw new ApiError(429, 'rate_limited', 'too many requests; slow down and retry');
    }

    const rawLimit = c.req.query('limit');
    const page = await listPublicDirectory(options.db, {
      since: c.req.query('since'),
      cursor: c.req.query('cursor'),
      limit: rawLimit === undefined ? DIRECTORY_DEFAULT_LIMIT : Number(rawLimit),
    });

    c.header('cache-control', `public, max-age=${DIRECTORY_CACHE_SECONDS}`);
    return c.json(page);
  });

  // Keyless buyer preview, the landing page's recent conversations, and the
  // attribution pixel. See `public-buyers.ts` for the throttles and caching.
  api.route(
    '/public/buyers',
    publicBuyerRoutes({
      db: options.db,
      model: options.interactiveModel ?? options.model,
      origin: (request) => publicOrigin(request),
    }),
  );

  // The public booking page (PRD §39): /calendar/<handle> reads these. Keyless
  // and throttled per address; a booking needs only a name, an email and a
  // slot the page still offers. See `crm.ts` for what a guest can see.
  api.route(
    '/public/calendar',
    publicCalendarRoutes({
      db: options.db,
      ...(options.mailer ? { mailer: options.mailer } : {}),
      ...(options.appUrl ? { appUrl: options.appUrl } : {}),
      ...(options.encryptionKey ? { encryptionKey: options.encryptionKey } : {}),
    }),
  );

  // The API described for machines. Keyless: an agent reads these before it
  // has a key, and there is nothing in them that is not in this file.
  api.get('/public/openapi.json', (c) => {
    c.header('cache-control', 'public, max-age=300');
    return c.json(openApiDocument(publicOrigin(c.req.raw), options.version ?? '0.0.0'));
  });

  api.get('/public/llms.txt', (c) => {
    c.header('cache-control', 'public, max-age=300');
    return c.text(llmsText(publicOrigin(c.req.raw)));
  });

  const publicOrigin = (request: Request): string => {
    if (options.apiUrl) return options.apiUrl.replace(/\/$/, '');
    if (options.appUrl) return options.appUrl.replace(/\/$/, '');
    return new URL(request.url).origin;
  };

  // ------------------------------------------------- Sign in with CoinPay
  // Above the session guard: these are browser redirects to and from CoinPay.
  // The pending state is server side and single use; the account is bound to
  // the CoinPay `sub` only (coinpay-signin.ts).
  const pendingCookie = (id: string, maxAge: number) =>
    `${COINPAY_PENDING_COOKIE}=${id}; Path=/api/v1/coinpay; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` +
    (secure ? '; Secure' : '');

  /** Whether to show the button on the sign-in page (public, says nothing else). */
  api.get('/coinpay/oauth/enabled', (c) => c.json({ enabled: Boolean(options.coinpaySignIn) }));

  api.get('/coinpay/oauth/start', async (c) => {
    const config = options.coinpaySignIn;
    if (!config) return c.text('Sign in with CoinPay is not configured.', 503);
    const mode = c.req.query('mode') === 'connect' ? 'connect' : 'login';
    let userId: string | null = null;
    if (mode === 'connect') {
      // A browser session, not a key: linking changes how the account signs in.
      const actor = await resolveActor(c.req.raw);
      if (!actor || actor.credential !== 'session') return c.redirect('/login?next=/settings', 302);
      userId = actor.userId;
    }
    const { id, url } = await beginCoinpaySignIn(options.db, config, {
      mode,
      userId,
      next: c.req.query('next') ?? null,
    });
    c.header('set-cookie', pendingCookie(id, COINPAY_PENDING_TTL_SECONDS));
    return c.redirect(url, 302);
  });

  api.get('/coinpay/oauth/callback', async (c) => {
    const config = options.coinpaySignIn;
    if (!config) return c.text('Sign in with CoinPay is not configured.', 503);
    const id = readCookie(c.req.header('cookie') ?? null, COINPAY_PENDING_COOKIE) ?? '';
    c.header('set-cookie', pendingCookie('', 0));
    const pending = await takePendingSignIn(options.db, id);
    if (!pending) return c.redirect('/login?error=coinpay_expired', 302);
    if (c.req.query('error')) return c.redirect('/login?error=coinpay_cancelled', 302);
    if (!stateMatches(pending.state, c.req.query('state'))) {
      return c.text('CoinPay sign-in failed: state mismatch.', 400);
    }
    const code = c.req.query('code');
    if (!code) return c.text('CoinPay sign-in failed: no code.', 400);

    let who: Awaited<ReturnType<typeof finishCoinpaySignIn>>;
    try {
      who = await finishCoinpaySignIn(config, {
        code,
        verifier: pending.verifier,
        nonce: pending.nonce,
      });
    } catch (error) {
      console.error('coinpay sign-in refused', error instanceof Error ? error.message : error);
      return c.text('CoinPay sign-in could not be verified.', 400);
    }

    if (pending.mode === 'connect') {
      const actor = await resolveActor(c.req.raw);
      if (!actor || actor.credential !== 'session' || actor.userId !== pending.userId) {
        return c.redirect('/login?error=coinpay_signin_first', 302);
      }
      const linked = await linkCoinpay(options.db, actor.userId, who);
      if (linked.ok) await applyCoinpayPass(options.db, actor.userId, who);
      if (linked.ok && who.openprofile_url) {
        try {
          await saveOpenProfileContact(profiles, actor.userId, who.openprofile_url);
        } catch {
          console.warn('coinpay OpenProfile import skipped');
        }
      }
      await repo.audit(options.db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: linked.ok ? 'auth.coinpay_linked' : 'auth.coinpay_link_refused',
        entityKind: 'user',
        entityId: actor.userId,
        detail: linked.ok ? {} : { reason: linked.reason },
      });
      return c.redirect(`/settings?coinpay=${linked.ok ? 'linked' : linked.reason}`, 302);
    }

    const { userId, created } = await userForCoinpay(options.db, who);
    await applyCoinpayPass(options.db, userId, who);
    const session = await startSession(options.db, userId, c.req.header('user-agent'));
    await repo.audit(options.db, {
      workspaceId: session.actor.workspaceId,
      actorKind: 'user',
      actorId: userId,
      eventType: created ? 'auth.coinpay_signup' : 'auth.coinpay_login',
      entityKind: 'user',
      entityId: userId,
      detail: {},
    });
    c.header('set-cookie', sessionCookie(session.token, session.expiresAt, secure), {
      append: true,
    });
    return c.redirect(pending.next, 302);
  });

  /**
   * The /checkout page posts its form here. Registered above the session gate
   * on purpose: a signed-out browser posting a form wants a redirect to /login
   * and back, not a 401 in JSON. The checkout resolves the actor itself, and
   * refuses a form posted from another site.
   */
  api.post('/billing/checkout/form', (c) => creditCheckout.POST(c.req.raw));

  // The hosted MCP server for ChatGPT and Claude, and its OAuth (mcp-server.ts).
  const mcpDeps: McpDeps = {
    db: options.db,
    origin: new URL(options.appUrl ?? 'https://outreachgraph.com').origin,
    version: options.version ?? '0.0.0',
    throttles,
    resolveActor,
    dispatch: async (request, actor) => {
      dispatched.set(request, actor);
      return app.fetch(request);
    },
  };
  mountMcp(app, mcpDeps);
  mountMcpOauth(api, mcpDeps);

  // RFC 8628: the code is entered on the user's own browser after existing
  // password or CoinPay sign-in. A device credential never becomes a session.
  const deviceOrigin = () => new URL(options.appUrl ?? 'https://outreachgraph.com').origin;
  api.post('/cli/device/start', async (c) => {
    c.header('cache-control', 'no-store');
    await throttles.take('deviceStart', clientIp(c.req.raw));
    const form = new URLSearchParams(await c.req.raw.text());
    if (form.get('client_id') !== DEVICE_CLIENT) return c.json({ error: 'invalid_client' }, 400);
    if (form.get('scope') !== 'campaigns:draft') return c.json({ error: 'invalid_scope' }, 400);
    return c.json(await startDevice(options.db, deviceOrigin()));
  });
  api.get('/cli/device/approve', async (c) => {
    const actor = await resolveActor(c.req.raw);
    if (actor?.credential !== 'session')
      return c.redirect('/login?next=%2Fapi%2Fv1%2Fcli%2Fdevice%2Fapprove', 302);
    if (!canApprove(actor) || !(await isEmailVerified(options.db, actor.userId)))
      return devicePage('A verified account with campaign permissions is required.', 403);
    const workspace = await queryOne<{ name: string }>(
      options.db,
      'SELECT name FROM workspaces WHERE id = ?',
      [actor.workspaceId],
    );
    return devicePage(
      'Enter only the code shown by your own terminal.',
      200,
      workspace?.name ?? actor.workspaceId,
    );
  });
  api.post('/cli/device/approve', async (c) => {
    if (c.req.header('origin') !== deviceOrigin())
      return devicePage(
        'This request did not come from the OutreachGraph approval page. Open it again to retry.',
        403,
      );
    const actor = await resolveActor(c.req.raw);
    if (actor?.credential !== 'session') return devicePage('Sign in first.', 403);
    await throttles.take('deviceApprove', actor.userId);
    const form = new URLSearchParams(await c.req.raw.text());
    const decision = form.get('decision');
    if (decision !== 'approve' && decision !== 'deny')
      return devicePage('Choose approve or deny.', 400);
    const changed = await approveDevice(
      options.db,
      actor,
      form.get('code') ?? '',
      decision === 'approve',
    );
    if (!changed)
      return devicePage(
        'The code is invalid, expired, already used, or your account cannot approve.',
        400,
      );
    return devicePage(
      decision === 'approve'
        ? 'Approved. Return to the app or terminal to confirm it connected. If the CLI stopped, run og auth resume on the same device. No messages have been sent.'
        : 'Denied. The terminal was not authorized.',
    );
  });
  api.post('/cli/device/token', async (c) => {
    c.header('cache-control', 'no-store');
    await throttles.take('devicePoll', clientIp(c.req.raw));
    const form = new URLSearchParams(await c.req.raw.text());
    if (form.get('client_id') !== DEVICE_CLIENT) return c.json({ error: 'invalid_client' }, 400);
    if (form.get('grant_type') !== DEVICE_GRANT)
      return c.json({ error: 'unsupported_grant_type' }, 400);
    const result = await pollDevice(options.db, form.get('device_code') ?? '');
    return 'error' in result ? c.json(result, 400) : c.json(result);
  });
  api.post('/cli/device/revoke', async (c) => {
    c.header('cache-control', 'no-store');
    const form = new URLSearchParams(await c.req.raw.text());
    if (form.get('client_id') !== DEVICE_CLIENT) return c.json({ error: 'invalid_client' }, 400);
    const token = form.get('token') ?? '';
    if (/^og_device_[A-Za-z0-9_-]{43}$/.test(token)) await revokeDevice(options.db, token);
    return c.json({});
  });

  // Everything else under /api/v1 is authenticated and workspace-scoped.
  api.use('*', async (c, next) => {
    const actor = await resolveActor(c.req.raw);
    if (!actor) throw ApiError.unauthorized();

    c.set('db', options.db);
    c.set('actor', actor);
    c.set('requestId', newId('auditEvent'));
    await next();
  });

  // Connect / Disconnect CoinPay (Settings). A person's own sign-in methods,
  // so only a browser session counts, never a workspace key.
  api.get('/me/coinpay', async (c) => {
    const actor = c.get('actor');
    if (actor.credential !== 'session') throw ApiError.forbidden('sign-in settings');
    return c.json({
      enabled: Boolean(options.coinpaySignIn),
      ...(await coinpayStatus(c.get('db'), actor.userId)),
    });
  });

  api.delete('/me/coinpay', async (c) => {
    const actor = c.get('actor');
    if (actor.credential !== 'session') throw ApiError.forbidden('sign-in settings');
    const result = await unlinkCoinpay(c.get('db'), actor.userId);
    if (!result.ok) {
      throw ApiError.badRequest(
        result.reason === 'only_sign_in'
          ? 'CoinPay is the only way into this account, so it stays connected.'
          : 'CoinPay is not connected.',
      );
    }
    await repo.audit(c.get('db'), {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'auth.coinpay_unlinked',
      entityKind: 'user',
      entityId: actor.userId,
      detail: {},
    });
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------- api keys
  //
  // Minted by a person with a session, used by their agents. A key cannot
  // mint keys: the credential that can create credentials stays with the
  // human who signs in.

  api.get('/api-keys', async (c) => {
    const actor = c.get('actor');
    return c.json({ keys: await listApiKeys(c.get('db'), actor.workspaceId) });
  });

  api.post('/api-keys', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (actor.credential === 'api_key') throw ApiError.forbidden('a key cannot mint keys');
    if (!canApprove(actor)) throw ApiError.forbidden('creating an API key');

    const body = safeJson(await c.req.raw.text());
    const name = typeof body.name === 'string' ? body.name : '';

    let minted;
    try {
      minted = await mintApiKey(db, {
        workspaceId: actor.workspaceId,
        organizationId: actor.organizationId,
        userId: actor.userId,
        name,
      });
    } catch (error) {
      if (error instanceof ApiKeyError) throw ApiError.badRequest(error.message);
      throw error;
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'api_key.created',
      entityKind: 'api_key',
      entityId: minted.id,
      detail: { name: minted.name, prefix: minted.prefix },
    });

    return c.json({ key: minted }, 201);
  });

  api.delete('/api-keys/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('revoking an API key');

    const revoked = await revokeApiKey(db, actor.workspaceId, c.req.param('id'));
    if (!revoked) throw ApiError.notFound('API key');

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'api_key.revoked',
      entityKind: 'api_key',
      entityId: c.req.param('id'),
      detail: {},
    });

    return c.json({ revoked: true, id: c.req.param('id') });
  });

  // -------------------------------------------------------------- autogtm
  //
  // The agent-facing surface, in its own module. It receives the approval
  // path rather than reimplementing it, which is what keeps this product
  // with exactly one way to send.
  api.route(
    '/autogtm',
    autogtmRoutes({
      approve: (db, actor, recommendation) =>
        approveRecommendation(db, options, actor, recommendation, {}),
      requireVerifiedEmail: (db, actor) => requireVerifiedEmail(db, actor),
      ...(options.leadEnrichment ? { leadEnrichment: options.leadEnrichment } : {}),
    }),
  );

  // ---------------------------------------------------------------- inbox
  //
  // Every conversation in the workspace, across campaigns and networks. Same
  // arrangement as AutoGTM: the approval path is handed in, so a reply sent
  // from the inbox is re-checked, audited and delivered exactly like a card
  // approved from the queue.
  api.route(
    '/inbox',
    inboxRoutes({
      approve: (db, actor, recommendation, editedBody) =>
        approveRecommendation(db, options, actor, recommendation, {
          ...(editedBody ? { editedBody } : {}),
        }),
      requireVerifiedEmail: (db, actor) => requireVerifiedEmail(db, actor),
    }),
  );

  // ------------------------------------------------ webhooks and CRM sync
  //
  // Where a workspace's events go once they leave the product. In a module of
  // its own; the emitting happens in the pipeline, where the events occur.
  {
    const webhookDeps = {
      encryptionKey: options.webhookKey,
      secretVault: options.encryptionKey,
      requireVerifiedEmail: (db: Client, actor: RequestActor) => requireVerifiedEmail(db, actor),
      lookup: options.webhookLookup,
      crmFetch: options.crmFetch,
      webhookFetch: options.webhookFetch,
    };
    api.route('/webhooks', webhookRoutes(webhookDeps));
    api.route('/integrations/crm', crmRoutes(webhookDeps));
    // The workspace's own CoinPay account: who is behind on paying them (Today).
    api.route(
      '/integrations/coinpay',
      coinpayRoutes({
        secretVault: options.encryptionKey,
        requireVerifiedEmail: (db: Client, actor: RequestActor) => requireVerifiedEmail(db, actor),
        merchantFor: options.coinpayMerchantFor,
        baseUrl: process.env.COINPAY_MERCHANT_API_URL,
      }),
    );
  }

  // ------------------------------------------------------------------ keys
  //
  // Seal v2: the workspace passphrase that opens its stored credentials.
  api.route(
    '/keys',
    keysRoutes({ vault: options.encryptionKey, unattendedKey: options.unattendedKey }),
  );

  // ------------------------------------------------------------- audience
  //
  // The workspace's own followers, likers, reposters and repliers as an
  // intake source. The reader is resolved from the workspace's connected
  // accounts in the pipeline, so this module decides who may ask and not how
  // to reach a network.
  api.route(
    '/audience',
    audienceRoutes({
      resolveReader: (db, watch) =>
        audienceReaderFor(db, watch, {
          ...(options.xOAuth ? { oauth: options.xOAuth } : {}),
          ...(options.encryptionKey ? { encryptionKey: options.encryptionKey } : {}),
          ...(options.xFetch ? { fetchImpl: options.xFetch } : {}),
          ...(options.blueskyFetch ? { blueskyFetch: options.blueskyFetch } : {}),
        }),
      requireVerifiedEmail: (db, actor) => requireVerifiedEmail(db, actor),
    }),
  );

  // ------------------------------------------------------------ job posts
  //
  // seo.rank audits of each lead's company homepage.
  api.route('/people', personSiteAuditRoutes());
  api.route('/site-audits', siteAuditRoutes());

  // Postings by URL or by keyword, and the people behind each one.
  api.route(
    '/job-posts',
    jobPostRoutes({ searcher: options.jobSearcher, reader: options.jobReader, throttles }),
  );

  // ------------------------------------------------------------- workflows
  //
  // Standing instructions in English, run on a schedule through the campaign,
  // targeting, discovery and job-post machinery above (PRD-ECO §14).
  api.route(
    '/workflows',
    workflowRoutes({
      model: options.model,
      searcher: options.workflowSearcher ?? options.jobSearcher,
      jobFeeds: options.jobFeeds,
      emailSendingEnabled: options.mailer !== undefined,
      launches: { githubToken: options.githubToken },
      vault: options.encryptionKey,
      requireVerifiedEmail: (db, actor, action) => requireVerifiedEmail(db, actor, action),
    }),
  );

  // ----------------------------------------------------------------- ideas
  //
  // What people keep asking for on Reddit, ranked; Build it hands one to chovy.com.
  api.route(
    '/ideas',
    ideaRoutes({
      model: options.model,
      chovy: options.chovy,
      chovyFetch: options.chovyFetch,
      redditFetch: options.redditFetch,
      archiveGapMs: options.ideaArchiveGapMs,
    }),
  );

  // ----------------------------------------------------------------- leads
  //
  // Buyer leads from public communities: monitors, intent-scored posts, reply
  // drafts. Drafts only; nothing here posts to a community.
  api.route(
    '/buyer-leads',
    leadRoutes({
      model: options.model,
      origin: (request) => publicOrigin(request),
      leadSources: options.leadSources,
      searcher: options.leadSearcher ?? options.jobSearcher,
    }),
  );

  // ----------------------------------------------------------- link posts
  //
  // "Draft a post from a link": a page becomes one hand-off card per network,
  // written in the workspace's voice. Drafts only; a person posts each one.
  api.route(
    '/link-posts',
    linkPostRoutes({
      model: options.model,
      fetchImpl: options.linkFetch,
      lookup: options.linkLookup,
      throttles,
    }),
  );

  // ----------------------------------------------------------- content studio
  //
  // Social posts, newsletters and articles are saved for editing and review.
  // The API never publishes them to a network.
  api.route('/content-drafts', contentDraftRoutes({ model: options.model, throttles }));

  // ------------------------------------------------------------------ intros
  //
  // Introductions between two members who both asked (PRD §38). The one
  // surface that crosses workspaces, and it carries only what each person
  // wrote on their own card. See `intros.ts` for what each side learns, when.
  api.route(
    '/intros',
    introRoutes({
      ...(options.mailer ? { mailer: options.mailer } : {}),
      ...(options.appUrl ? { appUrl: options.appUrl } : {}),
      ...(options.encryptionKey ? { encryptionKey: options.encryptionKey } : {}),
      ...(options.systemMailWorkspaceId
        ? { systemWorkspaceId: options.systemMailWorkspaceId }
        : {}),
    }),
  );

  // -------------------------------------------------------------------- crm
  //
  // Deals, call notes and reminders (PRD §39), plus the member's own booking
  // page and the PairUX calls booked on it.
  // Copy what outreach did (sent, replied, bounced, suppressed) into the CRM
  // now rather than on the next worker tick. Idempotent.
  api.post('/crm/sync', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'viewer')
      throw ApiError.forbidden('viewers can read the CRM, not change it');
    return c.json(await syncCrmFromOutreach(c.get('db'), actor.workspaceId));
  });
  api.route('/crm', crmDealRoutes());
  api.route(
    '/calendar',
    calendarRoutes({
      ...(options.mailer ? { mailer: options.mailer } : {}),
      ...(options.appUrl ? { appUrl: options.appUrl } : {}),
      ...(options.encryptionKey ? { encryptionKey: options.encryptionKey } : {}),
    }),
  );

  // ----------------------------------------------------------- content radar
  //
  // Discover what gets attention in each product's niche, why (the hook), and
  // turn the best of it into posts, a storyboard and an image card. The sweep
  // in the server runs it daily on its own; these routes are the same by hand.
  api.route(
    '/content-radar',
    contentRadarRoutes({
      model: options.model,
      throttles,
      reader: options.radarReader,
      fetchImpl: options.linkFetch,
      lookup: options.linkLookup,
    }),
  );

  // ----------------------------------------------------------------- team
  //
  // An organization has been a party of one since the schema was written:
  // `organization_members` was inserted at registration and never again. These
  // routes are the missing half — invite, accept, list, remove.
  //
  // Managing the team is owner/admin only. `member` deliberately cannot invite:
  // seats are what the organization is billed for, and a role that can add
  // them is a role that can raise the bill.

  /** Roles permitted to change who is in the organization. */
  const canManageTeam = (actor: RequestActor): boolean =>
    actor.role === 'owner' || actor.role === 'admin';

  api.get('/team', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    const [members, invitations] = await Promise.all([
      listMembers(db, actor.organizationId),
      // Pending invitations are seats already committed, so everyone who can
      // see the member list can see them. Only managing them is restricted.
      listInvitations(db, actor.organizationId),
    ]);

    return c.json({ members, invitations, canManage: canManageTeam(actor) });
  });

  api.post('/team/invitations', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canManageTeam(actor)) throw ApiError.forbidden('inviting people');
    // Same gate as anything else that sends mail on the account's behalf: an
    // unverified signup must not be able to mail strangers.
    await requireVerifiedEmail(db, actor, 'we email an invitation');

    const body = safeJson(await c.req.raw.text());
    const email = typeof body.email === 'string' ? body.email : '';
    const role = isInvitableRole(body.role) ? body.role : 'member';

    // Before minting anything: an invitation to a domain that cannot receive
    // mail is reported as sent and never arrives, so say so here instead.
    if (email.includes('@')) {
      const reachable = await checkMailDomain(email, options.mailResolver);
      if (!reachable.ok) {
        const message = reachable.suggestion
          ? `${reachable.domain} cannot receive email. Did you mean ${reachable.suggestion}?`
          : `${reachable.domain} cannot receive email. Check the address.`;
        throw ApiError.badRequest(message, {
          email: [message],
          ...(reachable.suggestion ? { suggestion: [reachable.suggestion] } : {}),
        });
      }
    }

    let minted;
    try {
      minted = await inviteMember(db, {
        organizationId: actor.organizationId,
        invitedBy: actor.userId,
        email,
        role,
      });
    } catch (error) {
      if (error instanceof TeamError) throw ApiError.badRequest(error.message);
      throw error;
    }

    const organization = await queryOne<{ name: string }>(
      db,
      'SELECT name FROM organizations WHERE id = ?',
      [actor.organizationId],
    );
    const inviter = await queryOne<{ email: string; name: string | null }>(
      db,
      'SELECT email, name FROM users WHERE id = ?',
      [actor.userId],
    );

    const link = `${options.appUrl ?? 'http://localhost:8080'}/join?token=${minted.token}`;

    // A send failure does not fail the request, for the same reason it does
    // not for verification: the invitation exists and its link is recoverable,
    // and a 500 here would leave a row nobody can see behind an error nobody
    // can act on.
    let sent = true;
    try {
      await (options.mailer ?? new ConsoleMailer()).send(
        invitationEmail(minted.email, link, {
          organization: organization?.name ?? 'their team',
          invitedBy: inviter?.name?.trim() || inviter?.email || 'A teammate',
          ...(inviter?.email ? { replyTo: inviter.email } : {}),
        }),
      );
    } catch (error) {
      sent = false;
      await repo.audit(db, {
        actorKind: 'system',
        eventType: 'email.send_failed',
        entityKind: 'user',
        entityId: actor.userId,
        detail: { kind: 'invitation', message: String(error) },
      });
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'team.invited',
      entityKind: 'user',
      entityId: minted.id,
      detail: { email: minted.email, role: minted.role, sent },
    });

    return c.json(
      { id: minted.id, email: minted.email, role: minted.role, expiresAt: minted.expiresAt, sent },
      201,
    );
  });

  api.delete('/team/invitations/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canManageTeam(actor)) throw ApiError.forbidden('withdrawing an invitation');

    if (!(await revokeInvitation(db, actor.organizationId, c.req.param('id')))) {
      throw ApiError.notFound('invitation');
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'team.invitation_revoked',
      entityKind: 'user',
      entityId: c.req.param('id'),
      detail: {},
    });

    return c.json({ revoked: true });
  });

  api.delete('/team/members/:userId', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const target = c.req.param('userId');

    if (!canManageTeam(actor)) throw ApiError.forbidden('removing a teammate');
    // Removing yourself is how an admin locks themselves out of an account
    // they are still responsible for. Leaving is a different feature.
    if (target === actor.userId) throw ApiError.badRequest('you cannot remove yourself');

    try {
      if (!(await removeMember(db, actor.organizationId, target))) {
        throw ApiError.notFound('member');
      }
    } catch (error) {
      if (error instanceof TeamError) throw ApiError.badRequest(error.message);
      throw error;
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'team.member_removed',
      entityKind: 'user',
      entityId: target,
      detail: {},
    });

    return c.json({ removed: true });
  });

  /**
   * Joining, once you are signed in.
   *
   * Authenticated on purpose: accepting has to attach the membership to an
   * account, so the web app sends the holder through signup or login first and
   * posts the token afterwards. The response names the workspace it joined so
   * the client can land somewhere real rather than on whichever workspace the
   * session happened to be pinned to.
   */
  api.post('/invitations/:token/accept', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    let accepted;
    try {
      accepted = await acceptInvitation(db, c.req.param('token'), actor.userId);
    } catch (error) {
      if (error instanceof TeamError) throw ApiError.badRequest(error.message);
      throw error;
    }

    // Land in the organization just joined. A session left pinned to the
    // user's own workspace makes an accepted invitation look like it did
    // nothing at all.
    const cookie = readCookie(c.req.header('cookie') ?? null, SESSION_COOKIE);
    if (cookie && accepted.workspaceId) {
      await switchSessionWorkspace(db, cookie, actor.userId, accepted.workspaceId);
    }

    await repo.audit(db, {
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'team.invitation_accepted',
      entityKind: 'user',
      entityId: actor.userId,
      detail: { organizationId: accepted.organizationId, role: accepted.role },
    });

    return c.json({
      joined: true,
      organizationId: accepted.organizationId,
      workspaceId: accepted.workspaceId,
      role: accepted.role,
    });
  });

  /**
   * Invitations addressed to the signed-in user, so joining does not depend on
   * the email arriving. Matched on the account's verified address.
   */
  api.get('/me/invitations', async (c) => {
    const actor = c.get('actor');
    return c.json({ invitations: await listInvitationsForUser(c.get('db'), actor.userId) });
  });

  api.post('/me/invitations/:id/accept', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    let accepted;
    try {
      accepted = await acceptInvitationForUser(db, c.req.param('id'), actor.userId);
    } catch (error) {
      if (error instanceof TeamError) throw ApiError.badRequest(error.message);
      throw error;
    }

    const cookie = readCookie(c.req.header('cookie') ?? null, SESSION_COOKIE);
    if (cookie && accepted.workspaceId) {
      await switchSessionWorkspace(db, cookie, actor.userId, accepted.workspaceId);
    }

    await repo.audit(db, {
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'team.invitation_accepted',
      entityKind: 'user',
      entityId: actor.userId,
      detail: {
        organizationId: accepted.organizationId,
        role: accepted.role,
        via: 'in_app',
      },
    });

    return c.json({
      joined: true,
      organizationId: accepted.organizationId,
      workspaceId: accepted.workspaceId,
      role: accepted.role,
    });
  });

  // ----------------------------------------------------------- workspaces
  //
  // `organizations → workspaces` has been in the schema since 0000, described
  // there as how an agency keeps one client's prospect graph out of another's.
  // Nothing could create a second one, and `sessions.workspace_id` was written
  // at login and never again, so nothing could move between them either.

  api.post('/workspaces', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canManageTeam(actor)) throw ApiError.forbidden('creating a workspace');

    const body = safeJson(await c.req.raw.text());
    const workspace = await createWorkspace(
      db,
      actor.organizationId,
      typeof body.name === 'string' ? body.name : '',
    );

    await repo.audit(db, {
      workspaceId: workspace.id,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'workspace.created',
      entityKind: 'workspace',
      entityId: workspace.id,
      detail: { name: workspace.name },
    });

    return c.json({ workspace }, 201);
  });

  api.post('/workspaces/:id/switch', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    const cookie = readCookie(c.req.header('cookie') ?? null, SESSION_COOKIE);
    // A service token has no session row to re-point. It names its workspace
    // on every request instead, so there is nothing here for it to do.
    if (!cookie) throw ApiError.badRequest('switching needs a browser session');

    if (!(await switchSessionWorkspace(db, cookie, actor.userId, c.req.param('id')))) {
      throw ApiError.notFound('workspace');
    }

    return c.json({ workspaceId: c.req.param('id') });
  });

  // ------------------------------------------------------------ campaigns
  api.get('/campaigns', async (c) => {
    const actor = c.get('actor');
    return c.json({ campaigns: await listCampaigns(c.get('db'), actor.workspaceId) });
  });

  api.get('/campaigns/:id', async (c) => {
    const actor = c.get('actor');
    const campaign = await repo.getCampaign(c.get('db'), actor.workspaceId, c.req.param('id'));
    if (!campaign) throw ApiError.notFound('campaign');
    const source = await campaignSourceStatus(c.get('db'), campaign.id);
    return c.json({
      campaign,
      // The URL the campaign reads on a schedule, and the networks it drafts for.
      source: {
        url: source?.source_url ?? null,
        postNetworks: parsePostNetworks(source?.post_networks ?? '[]'),
        checkedAt: source?.source_checked_at ?? null,
        error: source?.source_error ?? null,
      },
    });
  });

  /** Reads the campaign's source now instead of waiting for the schedule. */
  api.post('/campaigns/:id/source/check', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('reading a campaign source');
    if (!options.model) {
      throw new ApiError(
        503,
        'no_model',
        'no language model is configured, so posts cannot be drafted',
      );
    }
    const row = await queryOne<{
      id: string;
      workspace_id: string;
      offering_id: string;
      voice_profile_id: string | null;
      brief: string | null;
      source: string | null;
      post_networks: string;
      source_fingerprint: string | null;
    }>(
      db,
      `SELECT c.id, c.workspace_id, c.offering_id, c.voice_profile_id, c.brief,
              COALESCE(c.source_url, o.url) AS source, c.post_networks, c.source_fingerprint
         FROM campaigns c JOIN offerings o ON o.id = c.offering_id
        WHERE c.id = ? AND c.workspace_id = ?`,
      [c.req.param('id'), actor.workspaceId],
    );
    if (!row) throw ApiError.notFound('campaign');
    if (!row.source)
      throw ApiError.badRequest('this campaign has no source URL; set sourceUrl first');
    const result = await checkCampaignSource(
      { db, model: options.model, fetchImpl: options.linkFetch, lookup: options.linkLookup },
      { ...row, source: row.source },
      new Date(),
    );
    return c.json({ result });
  });

  /**
   * Follow nichedb.dev for a campaign: every few hours, read the open
   * collections that are people's own sites (webring members, OpenSite
   * records, profiles with a home page), queue a crawl per new site, and
   * come back. One pending run per campaign; POST again to change the
   * collections or the clock, DELETE to stop.
   */
  api.get('/campaigns/:id/discover/nichedb', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const campaign = await repo.getCampaign(db, actor.workspaceId, c.req.param('id'));
    if (!campaign) throw ApiError.notFound('campaign');
    const runs = await nichedbDiscoveryStatus(db, actor.workspaceId, campaign.id);
    return c.json({ campaignId: campaign.id, following: runs.length > 0, runs });
  });

  api.post('/campaigns/:id/discover/nichedb', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('following nichedb');
    const campaign = await repo.getCampaign(db, actor.workspaceId, c.req.param('id'));
    if (!campaign) throw ApiError.notFound('campaign');

    const raw = safeJson(await c.req.raw.text());
    const collections =
      Array.isArray(raw.collections) && raw.collections.length
        ? raw.collections
            .map((x: unknown) =>
              String(x)
                .toLowerCase()
                .replace(/[^a-z0-9-]/g, ''),
            )
            .filter(Boolean)
        : [...NICHEDB_DEFAULT_COLLECTIONS];
    const everyHours = Number(raw.everyHours);
    const everyMs =
      Number.isFinite(everyHours) && everyHours >= 0
        ? Math.round(everyHours * 3_600_000)
        : NICHEDB_DEFAULT_EVERY_MS;
    const limit =
      Number.isFinite(Number(raw.limit)) && Number(raw.limit) > 0
        ? Math.min(200, Math.round(Number(raw.limit)))
        : undefined;
    const since = typeof raw.since === 'string' && raw.since ? raw.since : null;

    // A new request replaces the pending schedule rather than adding to it.
    await stopNichedbDiscovery(db, actor.workspaceId, campaign.id);
    const result = await enqueue(db, {
      workspaceId: actor.workspaceId,
      kind: 'discover_nichedb',
      payload: {
        campaignId: campaign.id,
        collections,
        since,
        everyMs,
        ...(limit ? { limit } : {}),
      },
      dedupeKey: nichedbFirstDedupeKey(campaign.id),
    });
    return c.json(
      {
        ok: true,
        campaignId: campaign.id,
        queued: result.queued,
        jobId: result.id ?? null,
        collections,
        everyHours: everyMs / 3_600_000,
        since,
      },
      202,
    );
  });

  api.delete('/campaigns/:id/discover/nichedb', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('stopping nichedb discovery');
    const campaign = await repo.getCampaign(db, actor.workspaceId, c.req.param('id'));
    if (!campaign) throw ApiError.notFound('campaign');
    const removed = await stopNichedbDiscovery(db, actor.workspaceId, campaign.id);
    return c.json({ ok: true, campaignId: campaign.id, removed });
  });

  /**
   * The lead base: companies imported from open lists (Wikidata, the Majestic
   * Million, nichedb.dev collections), per source with today's count against
   * its cap and the last and next run. The table is shared by every
   * workspace, so any signed-in member may read it; only the service token
   * may change a source, because a cap is a cost decision for the whole
   * deployment, not for one customer.
   */
  /**
   * A preview of what a pick would choose, without queuing anything or
   * naming a campaign: imported companies with no people yet, weakest SEO
   * first by default (`sort=rank` for the importer's rank), `maxScore` to
   * keep only audited sites at or under a score.
   */
  api.get('/lead-sources/candidates', async (c) => {
    const q = c.req.query();
    const sources = q.sources ?? q.source;
    const limitIn = Number(q.limit);
    const leads = await pickImportedLeads(c.get('db'), c.get('actor').workspaceId, undefined, {
      ...(sources
        ? {
            sources: sources
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean),
          }
        : {}),
      ...(q.industry ? { industry: q.industry } : {}),
      ...(q.country ? { country: q.country } : {}),
      ...pickSeoOptions({ maxScore: q.maxScore, sort: q.sort }),
      limit: Number.isFinite(limitIn) && limitIn > 0 ? Math.min(200, Math.round(limitIn)) : 25,
    });
    return c.json({ leads, weakScore: WEAK_SEO_SCORE });
  });

  api.get('/lead-sources', async (c) => {
    const status = await leadBaseStatus(c.get('db'), {
      dailyTotal: Number(process.env.LEAD_IMPORT_DAILY_TOTAL ?? LEAD_IMPORT_DAILY_TOTAL),
    });
    return c.json(status);
  });

  api.patch('/lead-sources/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.userId !== 'usr_service') throw ApiError.forbidden('changing a lead source');
    const raw = safeJson(await c.req.raw.text());
    const dailyCap = Number(raw.dailyCap);
    const ok = await updateLeadSource(c.get('db'), c.req.param('id'), {
      ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
      ...(raw.dailyCap !== undefined && Number.isFinite(dailyCap) ? { dailyCap } : {}),
      ...(raw.runNow === true ? { runNow: true } : {}),
    });
    if (!ok) throw ApiError.notFound('lead source');
    const status = await leadBaseStatus(c.get('db'));
    return c.json({ ok: true, source: status.sources.find((s) => s.id === c.req.param('id')) });
  });

  /**
   * Enrich selectively: queue a crawl for imported companies this campaign
   * has not read yet, filtered by source, industry and country, best-ranked
   * first. Importing costs nothing; each crawl here is one site read (and at
   * most one model call), so the caller picks how many.
   */
  api.post('/campaigns/:id/discover/leads', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('queuing imported leads');
    const campaign = await repo.getCampaign(db, actor.workspaceId, c.req.param('id'));
    if (!campaign) throw ApiError.notFound('campaign');
    const raw = safeJson(await c.req.raw.text());
    const sources = Array.isArray(raw.sources)
      ? raw.sources.map((x: unknown) => String(x).trim()).filter(Boolean)
      : typeof raw.source === 'string' && raw.source.trim()
        ? [raw.source.trim()]
        : undefined;
    const limitIn = Number(raw.limit);
    const limit = Number.isFinite(limitIn) && limitIn > 0 ? Math.min(200, Math.round(limitIn)) : 25;
    const picked = await pickImportedLeads(db, actor.workspaceId, campaign.id, {
      ...(sources?.length ? { sources } : {}),
      ...(typeof raw.industry === 'string' ? { industry: raw.industry } : {}),
      ...(typeof raw.country === 'string' ? { country: raw.country } : {}),
      ...pickSeoOptions(raw),
      limit,
    });
    let queued = 0;
    for (const lead of picked) {
      const result = await enqueue(db, {
        workspaceId: actor.workspaceId,
        kind: 'crawl_site',
        payload: { url: `https://${lead.domain}`, campaignId: campaign.id },
        dedupeKey: `crawl:${campaign.id}:${lead.domain}`,
      });
      if (result.queued) queued += 1;
    }
    return c.json(
      {
        ok: true,
        campaignId: campaign.id,
        picked: picked.length,
        queued,
        leads: picked.map((l) => ({
          domain: l.domain,
          name: l.name,
          source: l.source,
          score: l.score,
          grade: l.grade,
          issues: l.issues,
        })),
      },
      202,
    );
  });

  /**
   * The front door (PRD §8).
   *
   * One box, two paths. A company website is crawled directly; a description
   * of a market goes to discovery, which names real companies and queues a
   * crawl for each. The caller gets a campaign id straight back and watches it
   * fill, because neither path can finish inside a request.
   */
  api.post('/campaigns', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('starting a campaign');
    await requireVerifiedEmail(db, actor);

    const body = safeJson(await c.req.raw.text());
    if (actor.credential === 'device' && body.autopilot === true)
      throw ApiError.forbidden('device tokens cannot enable autopilot');
    if (body.autopilot === true) refuseUnattended(actor, 'autopilot');
    const input = typeof body.input === 'string' ? body.input : '';

    // Every campaign reads a URL of its own on a schedule: the one given, else
    // the product's site. A campaign with neither has nothing to post about.
    const givenSource =
      body.sourceUrl === undefined ? undefined : normaliseSourceUrl(body.sourceUrl);
    if (body.sourceUrl !== undefined && !givenSource) {
      throw ApiError.badRequest('sourceUrl must be a web address, like https://example.com/blog');
    }
    if (!givenSource) {
      const product = await queryOne<{ url: string | null }>(
        db,
        typeof body.offeringId === 'string' && body.offeringId
          ? 'SELECT url FROM offerings WHERE id = ? AND workspace_id = ?'
          : 'SELECT url FROM offerings WHERE workspace_id = ? ORDER BY created_at LIMIT 1',
        typeof body.offeringId === 'string' && body.offeringId
          ? [body.offeringId, actor.workspaceId]
          : [actor.workspaceId],
      );
      if (product && !product.url) {
        throw ApiError.badRequest(
          'a campaign needs a URL to read: pass sourceUrl, or give the product a website',
          { sourceUrl: ['required'] },
        );
      }
    }

    let result;
    try {
      result = await createCampaignFromIntake(db, actor, input, {
        autopilot: body.autopilot === true,
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        // Which product this run sells. Omitted, it falls back to the
        // workspace's first offering, which is what every caller got before a
        // workspace could describe more than one thing.
        ...(typeof body.offeringId === 'string' && body.offeringId
          ? { offeringId: body.offeringId }
          : {}),
      });
    } catch (error) {
      if (error instanceof IntakeError) {
        throw ApiError.badRequest(error.message, { input: [error.message] });
      }
      if (error instanceof UnknownProductError) throw ApiError.notFound('product');
      throw error;
    }

    if (givenSource || body.postNetworks !== undefined) {
      const networks = parsePostNetworks(JSON.stringify(body.postNetworks ?? ['linkedin']));
      await db.execute({
        sql: `UPDATE campaigns SET source_url = COALESCE(?, source_url), post_networks = ?
               WHERE id = ? AND workspace_id = ?`,
        args: [givenSource ?? null, JSON.stringify(networks), result.campaignId, actor.workspaceId],
      });
    } else {
      await db.execute({
        sql: `UPDATE campaigns SET source_url = (SELECT url FROM offerings WHERE id = campaigns.offering_id)
               WHERE id = ? AND source_url IS NULL`,
        args: [result.campaignId],
      });
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'campaign.created',
      entityKind: 'campaign',
      entityId: result.campaignId,
      detail: {
        kind: result.kind,
        seed: result.seed,
        autopilot: result.autopilot,
        offeringId: result.offeringId,
      },
    });

    return c.json(result, 202);
  });

  /**
   * Many products at once: one per site, each with a campaign already searching.
   *
   * `{ domains: string | string[], autopilot?: boolean }` — a pasted list is
   * fine. Sites the workspace already sells are reported back, not duplicated.
   * Progress per site is `GET /batches/:batchId`.
   */
  api.post('/campaigns/bulk', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('starting campaigns');
    await requireVerifiedEmail(db, actor, 'we read your sites');

    // Checked here, not left to the jobs: without a model every one of them
    // would fail its way through the retries while the form said "queued".
    if (!options.model) {
      throw new ApiError(
        503,
        'composer_unavailable',
        'no language model is configured, so sites cannot be read into products yet',
      );
    }

    const body = safeJson(await c.req.raw.text());
    if (body.autopilot === true) refuseUnattended(actor, 'autopilot');

    let result;
    try {
      result = await queueBulkProducts(db, actor.workspaceId, body.domains, {
        autopilot: body.autopilot === true,
      });
    } catch (error) {
      if (error instanceof BulkProductsError) {
        throw ApiError.badRequest(error.message, { domains: [error.message] });
      }
      throw error;
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'campaign.bulk_queued',
      entityKind: 'workspace',
      entityId: actor.workspaceId,
      detail: {
        batchId: result.batchId,
        queued: result.queued.length,
        existing: result.existing.length,
        autopilot: body.autopilot === true,
      },
    });

    return c.json(result, 202);
  });

  /**
   * Changes one campaign: autopilot, run state, or name.
   *
   * All three in one route because they are all "edit this campaign" and the
   * client sends whichever fields it changed. Each is applied only when
   * present, so a form that posts just a name cannot silently switch autopilot
   * off by omitting it.
   */
  api.patch('/campaigns/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const campaignId = c.req.param('id');

    if (!canApprove(actor)) throw ApiError.forbidden('changing a campaign');

    const body = safeJson(await c.req.raw.text());
    const changed: Record<string, unknown> = {};
    let touched = false;

    if (actor.credential === 'oauth') {
      if (body.autopilot === true) refuseUnattended(actor, 'autopilot');
      if (body.autoReply !== undefined) refuseUnattended(actor, 'changing how replies are sent');
      if (body.limits !== undefined) refuseUnattended(actor, 'changing sending limits');
      if (body.status === 'active') {
        const current = await repo.getCampaign(db, actor.workspaceId, campaignId);
        if (current?.approval_mode === 'trusted_automation') {
          refuseUnattended(actor, 'resuming a campaign that sends without approval');
        }
      }
    }

    if (typeof body.autopilot === 'boolean') {
      // Turning it *on* spends money without asking again, so it carries the
      // same verification gate as starting a campaign.
      if (body.autopilot) await requireVerifiedEmail(db, actor);

      if (!(await setCampaignAutopilot(db, actor.workspaceId, campaignId, body.autopilot))) {
        throw ApiError.notFound('campaign');
      }

      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: body.autopilot ? 'campaign.autopilot_enabled' : 'campaign.autopilot_disabled',
        entityKind: 'campaign',
        entityId: campaignId,
        detail: {},
      });

      changed.autopilot = body.autopilot;
      touched = true;
    }

    if (body.sourceUrl !== undefined || body.postNetworks !== undefined) {
      const sets: string[] = [];
      const args: (string | null)[] = [];
      if (body.sourceUrl !== undefined) {
        const url = normaliseSourceUrl(body.sourceUrl);
        if (!url)
          throw ApiError.badRequest(
            'sourceUrl must be a web address, like https://example.com/blog',
          );
        // A new URL is a new source: forget what the old one looked like.
        sets.push('source_url = ?', 'source_fingerprint = NULL', 'source_checked_at = NULL');
        args.push(url);
        changed.sourceUrl = url;
      }
      if (body.postNetworks !== undefined) {
        const networks = parsePostNetworks(JSON.stringify(body.postNetworks), false);
        if (networks.length === 0)
          throw ApiError.badRequest('postNetworks needs at least one network');
        sets.push('post_networks = ?');
        args.push(JSON.stringify(networks));
        changed.postNetworks = networks;
      }
      const updated = await db.execute({
        sql: `UPDATE campaigns SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ?`,
        args: [...args, campaignId, actor.workspaceId],
      });
      if (Number(updated.rowsAffected ?? 0) === 0) throw ApiError.notFound('campaign');
      touched = true;
    }

    if (typeof body.name === 'string') {
      if (!(await renameCampaign(db, actor.workspaceId, campaignId, body.name))) {
        throw ApiError.notFound('campaign');
      }
      changed.name = body.name.trim();
      touched = true;
    }

    if (body.status === 'active' || body.status === 'paused') {
      if (!(await setCampaignStatus(db, actor.workspaceId, campaignId, body.status))) {
        throw ApiError.notFound('campaign');
      }
      changed.status = body.status;
      touched = true;
    } else if (body.status === 'archived') {
      if (!(await archiveCampaign(db, actor.workspaceId, campaignId))) {
        throw ApiError.notFound('campaign');
      }
      changed.status = 'archived';
      touched = true;
    }

    // The throughput and anti-spam knobs. Bounded by the schema rather than
    // here, so the API and any future settings screen refuse the same values.
    if (body.limits !== undefined) {
      const parsed = campaignLimitsSchema.safeParse(body.limits);
      if (!parsed.success) {
        throw ApiError.badRequest(
          `invalid limits: ${parsed.error.issues[0]?.message ?? 'bad shape'}`,
        );
      }

      const limits = Object.fromEntries(
        Object.entries(parsed.data).filter(([, value]) => value !== undefined),
      ) as Record<string, number>;

      if (Object.keys(limits).length === 0) {
        throw ApiError.badRequest('limits needs at least one field');
      }

      const merged = await setCampaignLimits(db, actor.workspaceId, campaignId, limits);
      if (!merged) throw ApiError.notFound('campaign');

      // Worth an audit row of its own: raising a send cap is the change most
      // likely to be asked about after the fact.
      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'campaign.limits_changed',
        entityKind: 'campaign',
        entityId: campaignId,
        detail: limits,
      });

      changed.limits = merged;
      touched = true;
    }

    // How replies are answered. `autonomous` is the one setting here that can
    // send a message nobody read, so it carries the same verification gate as
    // autopilot — and it still sends nothing unless the campaign is on trusted
    // automation and `decideAutoReply` finds every other condition held.
    if (body.autoReply !== undefined) {
      const parsed = autoReplySchema.safeParse(body.autoReply);
      if (!parsed.success) {
        throw ApiError.badRequest(
          `invalid autoReply: ${parsed.error.issues[0]?.message ?? 'bad shape'}`,
        );
      }
      if (parsed.data.mode === undefined && parsed.data.threshold === undefined) {
        throw ApiError.badRequest('autoReply needs mode or threshold');
      }
      if (parsed.data.mode === 'autonomous') await requireVerifiedEmail(db, actor);

      const saved = await setCampaignAutoReply(db, actor.workspaceId, campaignId, parsed.data);
      if (!saved) throw ApiError.notFound('campaign');

      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'campaign.auto_reply_changed',
        entityKind: 'campaign',
        entityId: campaignId,
        detail: saved,
      });

      changed.autoReply = saved;
      touched = true;
    }

    if (!touched) {
      throw ApiError.badRequest(
        'send at least one of autopilot, name, status, limits or autoReply',
      );
    }

    return c.json({ campaignId, ...changed });
  });

  // --------------------------------------------------------------- listening
  //
  // Where a campaign listens, kept beside the keywords it listens for. This is
  // per campaign and not per deployment on purpose: a workspace selling to
  // plumbers and one selling to clinics share a container and share nothing
  // else, and a single set of subreddits could only ever suit one of them.

  /**
   * Campaign hubs: the accounts the campaign's leads follow and reply to on
   * Bluesky and Mastodon, ranked, plus the leads' own X and LinkedIn handles
   * to watch by hand. GET is the last ranking; POST recomputes it (reads the
   * leads' public graphs, about a second per lead). Nothing is followed or
   * posted: myna watches the hubs and drafts replies a person approves.
   */
  api.get('/campaigns/:id/hubs', async (c) => {
    const actor = c.get('actor');
    try {
      const result = await getCampaignHubs(c.get('db'), actor.workspaceId, c.req.param('id'));
      const limit = Number(c.req.query('limit') ?? 0);
      return c.json(limit > 0 ? { ...result, hubs: result.hubs.slice(0, limit) } : result);
    } catch (error) {
      if (error instanceof CampaignNotFoundError) throw ApiError.notFound('campaign');
      throw error;
    }
  });

  api.post('/campaigns/:id/hubs', async (c) => {
    const actor = c.get('actor');
    if (!canApprove(actor)) throw ApiError.forbidden('ranking campaign hubs');
    try {
      const limit = Number(c.req.query('limit') ?? 0);
      const result = await computeCampaignHubs(c.get('db'), actor.workspaceId, c.req.param('id'), {
        ...(limit > 0 ? { limit } : {}),
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof CampaignNotFoundError) throw ApiError.notFound('campaign');
      throw error;
    }
  });

  api.get('/campaigns/:id/listening', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const campaignId = c.req.param('id');

    if (!(await campaignInWorkspace(db, actor.workspaceId, campaignId))) {
      throw ApiError.notFound('campaign');
    }

    const targets = await loadListeningTargets(db, actor.workspaceId, campaignId);

    return c.json({
      campaignId,
      ...targets,
      available: LISTEN_SOURCE_SLUGS,
      // What it would search for if switched on, so the screen can say so
      // before anyone commits to a set of communities.
      terms: await campaignTerms(db, actor.workspaceId, campaignId),
    });
  });

  api.put('/campaigns/:id/listening', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const campaignId = c.req.param('id');

    if (!canApprove(actor)) throw ApiError.forbidden('changing where a campaign listens');

    const body = safeJson(await c.req.raw.text());
    const { targets, unknown } = normaliseTargets({
      sources: stringList(body.sources),
      subreddits: stringList(body.subreddits),
      feeds: stringList(body.feeds),
    });

    // A typo would otherwise be dropped in silence, leaving the screen showing
    // listening as on while nothing polls.
    if (unknown.length > 0) {
      throw ApiError.badRequest(
        `unknown listening source: ${unknown.join(', ')}. Available: ${LISTEN_SOURCE_SLUGS.join(', ')}`,
      );
    }

    if (targets.sources.includes('rss') && targets.feeds.length === 0) {
      throw ApiError.badRequest(
        'rss needs at least one feed URL — a feed has no search of its own',
      );
    }

    if (!(await saveListeningTargets(db, actor.workspaceId, campaignId, targets))) {
      throw ApiError.notFound('campaign');
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'campaign.listening_changed',
      entityKind: 'campaign',
      entityId: campaignId,
      detail: { ...targets },
    });

    return c.json({ campaignId, ...targets });
  });

  /**
   * Communities worth listening to, found from the campaign's own keywords.
   *
   * Scoping Reddit is the difference between buyers and noise, and it asks the
   * operator to name subreddits they have usually never heard of. Reddit
   * indexes its own communities, so the product can answer that instead of
   * handing the research back.
   */
  api.get('/campaigns/:id/listening/suggestions', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const campaignId = c.req.param('id');

    if (!(await campaignInWorkspace(db, actor.workspaceId, campaignId))) {
      throw ApiError.notFound('campaign');
    }

    const terms = await campaignTerms(db, actor.workspaceId, campaignId);
    if (terms.length === 0) return c.json({ campaignId, terms, suggestions: [] });

    const suggest = options.suggestSubreddits ?? suggestSubreddits;

    try {
      return c.json({ campaignId, terms, suggestions: await suggest(terms) });
    } catch (error) {
      if (error instanceof FeedRateLimitError) {
        throw new ApiError(
          503,
          'suggestions_unavailable',
          'Reddit is rate limiting suggestions — try again shortly, or add subreddits by hand',
        );
      }
      throw error;
    }
  });

  api.get('/campaigns/:id/recommendations', async (c) => {
    const actor = c.get('actor');
    const limit = clampLimit(c.req.query('limit'));
    const rows = await c.get('db').execute({
      sql: `SELECT * FROM recommendations
             WHERE workspace_id = ? AND campaign_id = ? AND status = 'pending'
          ORDER BY priority DESC LIMIT ?`,
      args: [actor.workspaceId, c.req.param('id'), limit],
    });
    return c.json({ recommendations: rows.rows });
  });

  // ----------------------------------------------------------- prospects
  /**
   * Adds one prospect by GitHub handle and runs the full chain (PRD §8).
   *
   * Synchronous on purpose: a first-run user needs to see something appear,
   * and a background job that silently produces nothing is exactly the empty
   * app this replaces. The chain is a handful of GitHub calls, so it returns
   * in seconds. When that stops being true, this becomes a queued job and the
   * response becomes a job id — the route shape already allows it.
   */
  api.post('/prospects', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('adding prospects');

    const raw = safeJson(await c.req.raw.text());
    const parsed = addProspectSchema.safeParse({ handle: normalizeHandle(raw.handle) });
    if (!parsed.success) {
      throw ApiError.badRequest(
        'enter a GitHub username or profile URL',
        parsed.error.flatten().fieldErrors,
      );
    }

    const handle = parsed.data.handle;
    const campaignId = await ensureDefaultCampaign(db, actor.workspaceId);

    const result = await runPipeline(
      {
        db,
        workspaceId: actor.workspaceId,
        campaignId,
        providers: [],
        github: options.github ?? new GitHubProvider(),
        ...(options.model ? { model: options.model } : {}),
      },
      handle,
    );

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'prospect.added',
      entityKind: 'person',
      entityId: result.personId ?? handle,
      detail: { handle, stage: result.stage, stoppedBecause: result.stoppedBecause },
    });

    // A stopped chain is a real answer, not an error: "no GitHub profile for
    // that handle" is information the user needs, and 200 with a reason keeps
    // the client from treating a typo as a server fault.
    return c.json({
      added: result.stage !== 'stopped',
      personId: result.personId,
      stage: result.stage,
      identitiesLinked: result.identitiesLinked,
      signalsStored: result.signalsStored,
      recommendationId: result.recommendationId,
      ...(result.stoppedBecause ? { reason: result.stoppedBecause } : {}),
    });
  });

  // ---------------------------------------------------------- onboarding
  /**
   * Reads your own site and drafts your profile (PRD §7, §11).
   *
   * The mirror image of the crawler that reads a prospect's site: the page
   * belongs to the person signing up, and what comes back describes their
   * business rather than a lead — what they sell, who plausibly buys it, how
   * they write, and where those buyers are active.
   *
   * Nothing is saved here. The reply is a draft to correct, because it is a
   * model's reading of a marketing page and not a fact about someone's company.
   * `PUT` is what commits it.
   *
   * Verified email is required before the model runs. An unverified signup is
   * an unattributed one, and this is the first route where a stranger can spend
   * our tokens.
   */
  api.post('/onboarding/profile', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('setting up the workspace');
    await requireVerifiedEmail(db, actor, 'we read your site');

    if (!options.model) {
      throw new ApiError(
        503,
        'composer_unavailable',
        'no language model is configured; fill the profile in by hand for now',
      );
    }

    const raw = safeJson(await c.req.raw.text());
    if (typeof raw.url !== 'string' || !raw.url.trim()) {
      throw ApiError.badRequest('enter your website address', { url: ['required'] });
    }

    let target: URL;
    try {
      target = new URL(normaliseUrl(raw.url));
    } catch {
      throw ApiError.badRequest('that does not look like a web address', { url: ['invalid'] });
    }

    const page = await (options.site ?? new SiteProvider()).crawl(target.toString());
    if (page.outcome !== 'ok') {
      // The site's own answer, phrased for the person who owns it.
      const why =
        page.outcome === 'robots_denied'
          ? 'your robots.txt blocks us from reading it'
          : `we could not read it (${page.outcome})`;
      throw ApiError.badRequest(`we could not read ${target.hostname}: ${why}`, {
        url: [page.outcome],
      });
    }

    const result = await draftProfile(options.model, page.pageText ?? '', page.finalUrl);
    if (!result.ok || !result.draft) {
      throw new ApiError(502, 'profile_draft_failed', result.reason ?? 'could not draft a profile');
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'onboarding.profile_drafted',
      entityKind: 'workspace',
      entityId: actor.workspaceId,
      detail: { url: page.finalUrl },
    });

    return c.json({
      url: page.finalUrl,
      companyName: page.company.name,
      draft: result.draft,
    });
  });

  /**
   * Commits the profile the person confirmed.
   *
   * Takes the edited draft rather than re-reading the site: what is saved has
   * to be what they approved, and re-running the model here would quietly
   * replace their corrections with a fresh guess.
   */
  api.put('/onboarding/profile', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('setting up the workspace');

    const raw = safeJson(await c.req.raw.text());
    const parsed = workspaceProfileSchema.safeParse(raw);
    if (!parsed.success) {
      // Keyed by full path, not by `flatten().fieldErrors` — that reports the
      // top-level object ("offering"), which tells someone staring at a form
      // nothing about which line of which list it objected to.
      const details: Record<string, string[]> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path.join('.') || 'profile';
        (details[key] ??= []).push(issue.message);
      }
      throw ApiError.badRequest('that profile is incomplete', details);
    }

    // `?new=1` adds a product instead of editing one. Without it, saving a
    // second product lands on the first row and quietly replaces the product
    // the workspace already sells.
    const create = c.req.query('new') === '1';

    let saved;
    try {
      saved = await saveWorkspaceProfile(db, actor.workspaceId, parsed.data, { create });
    } catch (error) {
      if (error instanceof UnknownProductError) throw ApiError.notFound('product');
      throw error;
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: create ? 'onboarding.product_added' : 'onboarding.profile_saved',
      entityKind: 'offering',
      entityId: saved.offeringId,
      detail: { name: parsed.data.offering.name },
    });

    return c.json({ saved: true, ...saved });
  });

  /**
   * What the workspace believes about one of its products.
   *
   * `?offeringId=` picks which. Absent, it is the first — the answer every
   * caller got back when a workspace could only describe one thing.
   */
  api.get('/onboarding/profile', async (c) => {
    const actor = c.get('actor');
    const offeringId = c.req.query('offeringId');
    const profile = await loadWorkspaceProfile(
      c.get('db'),
      actor.workspaceId,
      offeringId || undefined,
    );
    return c.json(profile);
  });

  /** One product with its campaign, leads and latest messages, for its page. */
  api.get('/products/:id/overview', async (c) => {
    const actor = c.get('actor');
    const overview = await loadProductOverview(c.get('db'), actor.workspaceId, c.req.param('id'));
    if (!overview) throw ApiError.notFound('product');
    return c.json(overview);
  });

  /** Everything the workspace sells. */
  api.get('/products', async (c) => {
    const actor = c.get('actor');
    const products = await listProducts(c.get('db'), actor.workspaceId);
    return c.json({ products });
  });

  /**
   * Sets or clears a product's demo video.
   *
   * Its own route rather than a field on the profile save: that save rewrites
   * every column it is given, so a client that predates the field would blank
   * the link on every edit.
   */
  api.put('/products/:id/demo', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('changing a product');

    const body = (await c.req.json().catch(() => ({}))) as { demoUrl?: unknown };
    let demoUrl: string | null = null;
    if (body.demoUrl !== null && body.demoUrl !== undefined && body.demoUrl !== '') {
      demoUrl = normaliseBookingUrl(String(body.demoUrl)) ?? null;
      if (!demoUrl) throw ApiError.badRequest('demoUrl must be an https link');
    }

    const result = await db.execute({
      sql: 'UPDATE offerings SET demo_url = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
      args: [demoUrl, now(), c.req.param('id'), actor.workspaceId],
    });
    if (Number(result.rowsAffected ?? 0) === 0) throw ApiError.notFound('product');

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'onboarding.demo_set',
      entityKind: 'offering',
      entityId: c.req.param('id'),
      detail: { demoUrl },
    });

    return c.json({ offeringId: c.req.param('id'), demoUrl });
  });

  /**
   * A product's brain as markdown files: positioning, voice, audience and
   * objections in the layout a marketing team keeps in git (docs/brain-repo.md).
   * `?slug=` writes the paths under `knowledge/<slug>/` for a multi-product brain.
   */
  api.get('/products/:id/brain', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.query('slug')?.trim() || undefined;
    const brain = await exportBrain(c.get('db'), actor.workspaceId, c.req.param('id'), {
      ...(slug ? { slug } : {}),
    });
    if (!brain) throw ApiError.notFound('product');
    return c.json(brain);
  });

  /**
   * Writes edited brain files back: positioning to the offering, voice to the
   * product's voice profile (samples and claims to avoid included). Audience
   * and objections are export-only. Fields the files leave out are kept.
   */
  api.put('/products/:id/brain', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('changing a product');

    const body = brainImportSchema.safeParse(safeJson(await c.req.raw.text()));
    if (!body.success) throw ApiError.badRequest('body must be {files: {path: markdown}}');

    let parsed;
    try {
      parsed = validateBrain(body.data.files, body.data.slug || undefined);
    } catch (error) {
      if (error instanceof BrainValidationError) {
        throw ApiError.badRequest(error.message, error.details);
      }
      throw error;
    }

    const result = await importBrain(db, actor.workspaceId, c.req.param('id'), parsed);
    if (!result) throw ApiError.notFound('product');

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'onboarding.brain_imported',
      entityKind: 'offering',
      entityId: result.offeringId,
      detail: { product: result.product, voice: result.voice },
    });

    return c.json({ saved: true, ...result });
  });

  /**
   * Stops selling a product without deleting what it did.
   *
   * Archiving rather than deleting: an offering is referenced by campaigns,
   * which are referenced by recommendations, actions and interactions — the
   * record of every message already sent. Removing the row to tidy a settings
   * page would take that history with it. Archived campaigns are skipped by
   * the pipeline and by autopilot, which is the behaviour actually wanted.
   */
  api.delete('/products/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('archiving a product');

    const owned = await queryOne<{ id: string }>(
      db,
      'SELECT id FROM offerings WHERE id = ? AND workspace_id = ?',
      [c.req.param('id'), actor.workspaceId],
    );
    if (!owned) throw ApiError.notFound('product');

    const result = await db.execute({
      sql: `UPDATE campaigns SET status = 'archived', updated_at = ?
             WHERE workspace_id = ? AND offering_id = ? AND status != 'archived'`,
      args: [now(), actor.workspaceId, owned.id],
    });

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'onboarding.product_archived',
      entityKind: 'offering',
      entityId: owned.id,
      detail: { campaigns: Number(result.rowsAffected ?? 0) },
    });

    return c.json({ archived: true, offeringId: owned.id });
  });

  // ------------------------------------------------------------ by url
  /**
   * Adds prospects from company URLs (PRD §8, URL-first intake).
   *
   * Accepts one URL or up to a hundred, and answers immediately with a batch
   * id. Nothing is fetched inside the request: a single URL fans out to a
   * crawl, an extraction, an identity resolution per person named and a draft
   * per recommendation, and doing that inline for a hundred URLs is not a slow
   * request but a request that never returns.
   *
   * A URL already queued is reported as a duplicate rather than rejected. The
   * same address appearing twice in one paste is a normal thing for a human to
   * do and must not fail the other ninety-nine.
   */
  api.post('/prospects/by-url', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('adding prospects');

    const raw = safeJson(await c.req.raw.text());
    const submitted = Array.isArray(raw.urls) ? raw.urls : [raw.url];

    const cleaned: string[] = [];
    const rejected: { url: string; reason: string }[] = [];
    const seen = new Set<string>();

    for (const entry of submitted) {
      if (typeof entry !== 'string' || !entry.trim()) continue;

      let parsed: URL;
      try {
        parsed = new URL(normaliseUrl(entry));
      } catch {
        rejected.push({ url: String(entry), reason: 'not a url' });
        continue;
      }

      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        rejected.push({ url: entry, reason: 'unsupported scheme' });
        continue;
      }

      // `new URL` is far more permissive than a domain is: prefixing a scheme
      // onto free text such as "not a url at all" produces a URL object with a
      // one-word host, which would otherwise become a crawl job that can only
      // ever fail. Require something that looks like a registrable domain.
      if (
        !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(parsed.hostname)
      ) {
        rejected.push({ url: entry, reason: 'not a domain' });
        continue;
      }

      // Deduped by host, not by the full string: `example.com`,
      // `https://example.com/` and `https://www.example.com` are one company,
      // and crawling a homepage three times helps nobody.
      const key = parsed.hostname.replace(/^www\./, '').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      cleaned.push(parsed.toString());
    }

    if (cleaned.length === 0) {
      throw ApiError.badRequest('enter at least one company URL', { urls: ['none were usable'] });
    }

    if (cleaned.length > MAX_BULK_URLS) {
      throw ApiError.badRequest(`at most ${MAX_BULK_URLS} URLs at a time`, {
        urls: [`received ${cleaned.length}`],
      });
    }

    const batchId = newId('job');
    const queued: string[] = [];
    const duplicates: string[] = [];

    for (const url of cleaned) {
      const result = await enqueue(db, {
        workspaceId: actor.workspaceId,
        kind: 'crawl_site',
        payload: { url },
        batchId,
        // One outstanding crawl per host per workspace. Releases itself when
        // the job finishes, so the site can be re-crawled later.
        dedupeKey: `crawl:${new URL(url).hostname.replace(/^www\./, '')}`,
      });

      if (result.queued) queued.push(url);
      else duplicates.push(url);
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'prospects.bulk_queued',
      entityKind: 'job',
      entityId: batchId,
      detail: { queued: queued.length, duplicates: duplicates.length, rejected: rejected.length },
    });

    return c.json(
      {
        batchId,
        queued: queued.length,
        urls: queued,
        ...(duplicates.length ? { duplicates } : {}),
        ...(rejected.length ? { rejected } : {}),
      },
      202,
    );
  });

  /**
   * Progress for one bulk submission.
   *
   * Reports the individual rows, not just counts: after a hundred URLs the
   * useful question is which ones failed and why, and that answer is on the row.
   */
  api.get('/batches/:id', async (c) => {
    const actor = c.get('actor');
    const status = await batchStatus(c.get('db'), actor.workspaceId, c.req.param('id'));

    if (!status) throw ApiError.notFound('batch');
    return c.json(status);
  });

  // -------------------------------------------------------------- people
  /**
   * The prospect list, ranked the way the UI ranks everything else — by
   * opportunity, so the top of the list is the top of the queue.
   */
  api.get('/people', async (c) => {
    const actor = c.get('actor');
    const limit = clampLimit(c.req.query('limit'));
    const campaignId = c.req.query('campaignId');

    const rows = await c.get('db').execute({
      sql: `SELECT p.id, p.kind, p.display_name, p.current_title, p.avatar_url, p.identity_confidence,
                   p.status,
                   co.name AS current_company,
                   cp.status AS prospect_status, cp.interaction_state,
                   s.opportunity, s.icp_fit, s.intent, s.reachability,
                   (SELECT COUNT(*) FROM signals g
                     WHERE g.person_id = p.id AND g.workspace_id = cp.workspace_id)
                     AS signal_count
              FROM campaign_people cp
              JOIN people p ON p.id = cp.person_id
              LEFT JOIN companies co ON co.id = p.current_company_id
              LEFT JOIN scores s
                     ON s.person_id = cp.person_id AND s.campaign_id = cp.campaign_id
             WHERE cp.workspace_id = ? AND p.status != 'deleted'
                   ${campaignId ? 'AND cp.campaign_id = ?' : ''}
          ORDER BY COALESCE(s.opportunity, -1) DESC, p.display_name ASC
             LIMIT ?`,
      args: [actor.workspaceId, ...(campaignId ? [campaignId] : []), limit],
    });

    return c.json({ people: rows.rows });
  });

  /**
   * People handed over from a social client: a handle, a display name, a bio
   * and a profile URL, and nothing more. myna sends the accounts it follows
   * (or their followers) here so OutreachGraph can decide whether each is
   * worth an offer. Every person lands in a campaign, the bio becomes a
   * signal, and an `openprofile` job reads what their profile and home page
   * say, so a card can appear once there is something to act on.
   *
   * 202 rather than 201 because the person exists but the assessment has not
   * run: the profile read and the recommendation follow in the worker.
   */
  api.post('/people/from-social', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('adding people');

    const raw = safeJson(await c.req.raw.text());
    const submitted = Array.isArray(raw.people)
      ? raw.people
      : raw.handle !== undefined
        ? [raw]
        : [];
    if (!submitted.length)
      throw ApiError.badRequest('people is required: [{ network, handle, ... }]');
    if (submitted.length > MAX_SOCIAL_INTAKE) {
      throw ApiError.badRequest(`at most ${MAX_SOCIAL_INTAKE} people per request`);
    }

    let campaignId =
      typeof raw.campaignId === 'string' && raw.campaignId.trim()
        ? raw.campaignId.trim()
        : undefined;
    if (campaignId) {
      const owned = await queryOne<{ id: string }>(
        db,
        `SELECT id FROM campaigns WHERE id = ? AND workspace_id = ? AND status != 'archived'`,
        [campaignId, actor.workspaceId],
      );
      if (!owned) throw ApiError.notFound('campaign');
    } else {
      campaignId = await ensureDefaultCampaign(db, actor.workspaceId);
    }

    const source =
      typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 40) : 'api';
    const text = (entry: Record<string, unknown>, key: string): string | undefined =>
      typeof entry[key] === 'string' ? (entry[key] as string) : undefined;
    const result = await intakeSocialPeople(
      { db },
      {
        workspaceId: actor.workspaceId,
        campaignId,
        source,
        people: (submitted as Record<string, unknown>[]).map((entry) => ({
          network: String(entry.network ?? ''),
          handle: String(entry.handle ?? ''),
          profileUrl: text(entry, 'profileUrl'),
          platformUserId: text(entry, 'platformUserId'),
          displayName: text(entry, 'displayName'),
          bio: text(entry, 'bio'),
          avatarUrl: text(entry, 'avatarUrl'),
          followers: typeof entry.followers === 'number' ? entry.followers : undefined,
          via: text(entry, 'via'),
        })),
      },
    );

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'people.social_intake',
      entityKind: 'campaign',
      entityId: campaignId,
      detail: {
        source,
        created: result.created,
        existing: result.existing,
        queued: result.queued,
        rejected: result.rejected.length,
      },
    });

    return c.json({ campaignId, ...result }, 202);
  });

  /**
   * Switch a person's OpenProfile.md public or private. Operator only: making
   * a profile public is publishing what this workspace holds about somebody,
   * and that is the workspace's decision to make and to answer for. The
   * reading and the editing routes sit above the authentication gate.
   */
  api.post('/people/:id/openprofile/publish', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const personId = c.req.param('id');
    if (!canApprove(actor)) throw ApiError.forbidden('publishing a profile');

    const body = z.object({ public: z.boolean() }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) throw ApiError.badRequest('expected { public: true | false }');

    const held = await heldPerson(db, personId, actor.workspaceId);
    if (!held) throw ApiError.notFound('person');
    const person = await repo.getPerson(db, personId);
    if (!person) throw ApiError.notFound('person');
    if (body.data.public && person.status !== 'active')
      throw new ApiError(409, 'not_publishable', 'a suppressed person is never public');
    if (body.data.public && !(await generatedProfile(db, personId)))
      throw new ApiError(409, 'not_publishable', 'no OpenProfile.md has been assembled yet');

    const saved = await saveSettings(db, personId, { public: body.data.public });
    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: saved.public ? 'openprofile.published' : 'openprofile.unpublished',
      entityKind: 'person',
      entityId: personId,
      detail: { public: saved.public },
    });

    return c.json({
      personId,
      public: saved.public,
      publishedAt: saved.publishedAt,
      url: saved.public
        ? `${origin}/api/v1/people/${encodeURIComponent(personId)}/openprofile.md`
        : null,
    });
  });

  api.get('/people/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const personId = c.req.param('id');

    const person = await repo.getPerson(db, personId);
    if (!person || person.status === 'deleted') throw ApiError.notFound('person');
    if (!(await repo.workspaceHoldsPerson(db, personId, actor.workspaceId)))
      throw ApiError.notFound('person');

    const [
      identities,
      companyIdentities,
      signals,
      provenance,
      emailCandidates,
      membership,
      openprofile,
      profileSettings,
      siteAudit,
    ] = await Promise.all([
      repo.listIdentities(db, personId),
      repo.listCompanyIdentities(db, personId),
      repo.listPersonSignals(db, actor.workspaceId, personId),
      repo.listProvenance(db, personId),
      // Served here rather than behind its own fetch: deciding on an address
      // is a judgement about this person, made with their evidence on screen.
      candidatesForPerson(db, actor.workspaceId, personId),
      // Which campaign this person belongs to, so anything acting on them
      // acts within it. Without this a caller has to guess, and a wrong
      // guess enrols somebody into a campaign they were never part of —
      // which then scores and drafts for them against the wrong brief.
      queryOne<{ campaign_id: string }>(
        db,
        `SELECT cp.campaign_id
             FROM campaign_people cp
             JOIN campaigns c ON c.id = cp.campaign_id
            WHERE cp.person_id = ? AND c.workspace_id = ? AND c.status != 'archived'
         ORDER BY cp.updated_at DESC
            LIMIT 1`,
        [personId, actor.workspaceId],
      ),
      queryOne<{ markdown: string; generated_at: string; published_url: string | null }>(
        db,
        'SELECT markdown, generated_at, published_url FROM openprofiles WHERE person_id = ?',
        [personId],
      ),
      loadSettings(db, personId),
      // The latest seo.rank audit of their company's homepage: an outreach
      // angle on the page, and the same one the composer is offered.
      siteAuditForPerson(db, personId),
    ]);

    return c.json({
      person,
      campaignId: membership?.campaign_id ?? null,
      siteAudit,
      identities,
      companyIdentities,
      signals,
      provenance,
      emailCandidates,
      // Where the assembled OpenProfile.md is served, once the job has run.
      openprofile: openprofile
        ? {
            url: `/api/v1/people/${personId}/openprofile.md`,
            generatedAt: openprofile.generated_at,
            publishedUrl: openprofile.published_url,
            public: profileSettings.public,
            handle: profileSettings.handle,
            claimedAt: profileSettings.claimedAt,
            editedAt: profileSettings.updatedAt,
            // Emoji, Pronouns and Web as the file states them, owner's
            // corrections applied. Null is unstated, never a guess.
            ...profileMarks(
              composeProfile(openprofile.markdown, profileSettings.overrides, 'private').doc,
            ),
          }
        : null,
    });
  });

  api.get('/people/:id/identities', async (c) => {
    const db = c.get('db');
    const personId = c.req.param('id');
    if (!(await repo.workspaceHoldsPerson(db, personId, c.get('actor').workspaceId)))
      throw ApiError.notFound('person');
    const identities = await repo.listIdentities(db, personId);
    return c.json({ identities });
  });

  api.get('/people/:id/signals', async (c) => {
    const actor = c.get('actor');
    const signals = await repo.listPersonSignals(c.get('db'), actor.workspaceId, c.req.param('id'));
    return c.json({ signals });
  });

  /**
   * Records that this person replied, which takes them out of cold outreach.
   *
   * The product sends over SMTP and reads no mailbox, so it cannot notice a
   * reply by itself. Until inbound polling exists, this route is how a reply
   * becomes something the policy engine can act on: `conversation_open` then
   * refuses further outreach, and a follow-up has to be an explicit human
   * decision rather than the queue's next tick.
   *
   * Idempotent by intent rather than by constraint — recording a second reply
   * is a real event, and the gate only asks whether any exist.
   */
  api.post('/people/:id/replied', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const personId = c.req.param('id');
    const body = await parseBody(c.req.raw, recordReplySchema);

    const person = await repo.getPerson(db, personId);
    if (!person) throw ApiError.notFound('person');
    if (!(await repo.workspaceHoldsPerson(db, personId, actor.workspaceId)))
      throw ApiError.notFound('person');

    const contact = await repo.resolveContactAddress(db, personId);
    const at = body.occurredAt ?? now();
    const address = body.fromAddress?.trim().toLowerCase() ?? contact?.address ?? null;

    const interactionId = newId('interaction');

    await db.execute({
      sql: `INSERT INTO interactions (id, workspace_id, person_id, network, direction,
            state, body, contact_address, shared_inbox, occurred_at, recorded_at)
            VALUES (?, ?, ?, 'email', 'inbound', 'replied', ?, ?, ?, ?, ?)`,
      args: [
        interactionId,
        actor.workspaceId,
        personId,
        body.body ?? null,
        address,
        contact?.shared ? 1 : 0,
        at,
        now(),
      ],
    });

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'interaction.reply_recorded',
      entityKind: 'person',
      entityId: personId,
      detail: { address },
    });

    // A reply typed in by hand gets the same triage as one read from the
    // mailbox: a label, and a drafted answer when it is worth one. Without
    // its words there is nothing to label, so a bare "they replied" is left
    // as the fact it is.
    if (body.body?.trim()) {
      await queueTriage(db, actor.workspaceId, interactionId);
    }

    await emitWebhookEvent(db, actor.workspaceId, 'reply.received', {
      personId,
      network: 'email',
      ...(address ? { fromAddress: address } : {}),
      ...(body.body ? { body: body.body.slice(0, 2000) } : {}),
      occurredAt: at,
      recordedBy: 'user',
    });

    return c.json({ recorded: true, personId, conversationOpen: true });
  });

  // ------------------------------------------------- reaching people at all
  /**
   * Candidate personal addresses for one prospect.
   *
   * Every prospect in production resolves to their company's shared inbox
   * because none of them has a personal address, which is why the address
   * limits refuse almost everything. These are proposals for a human to decide
   * on — nothing here is reachable until one is confirmed.
   */
  api.get('/people/:id/email-candidates', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const personId = c.req.param('id');

    const person = await repo.getPerson(db, personId);
    if (!person) throw ApiError.notFound('person');
    if (!(await repo.workspaceHoldsPerson(db, personId, actor.workspaceId)))
      throw ApiError.notFound('person');

    return c.json({
      personId,
      candidates: await candidatesForPerson(db, actor.workspaceId, personId),
    });
  });

  /**
   * Accepts an address, which is the only path from a proposal to a send.
   *
   * Writes the `social_identities` row the sender reads, so the prospect stops
   * resolving to a shared inbox — and, because the address is now personal,
   * stops being rate-limited alongside every colleague behind that mailbox.
   */
  api.post('/people/:id/email-candidates/confirm', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const personId = c.req.param('id');

    if (!canApprove(actor)) throw ApiError.forbidden('this role cannot confirm an address');

    const body = await parseBody(c.req.raw, decideEmailCandidateSchema);
    const person = await repo.getPerson(db, personId);
    if (!person) throw ApiError.notFound('person');
    if (!(await repo.workspaceHoldsPerson(db, personId, actor.workspaceId)))
      throw ApiError.notFound('person');

    const result = await confirmCandidate(db, {
      workspaceId: actor.workspaceId,
      personId,
      address: body.address,
      actorId: actor.userId,
    });

    if (!result.confirmed) throw ApiError.badRequest('that address could not be confirmed');

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'person.address_confirmed',
      entityKind: 'person',
      entityId: personId,
      detail: { address: body.address.trim().toLowerCase() },
    });

    return c.json({ confirmed: true, personId, address: body.address.trim().toLowerCase() });
  });

  /** Records that a proposed address is wrong, so it is not offered again. */
  api.post('/people/:id/email-candidates/reject', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const personId = c.req.param('id');

    if (!canApprove(actor)) throw ApiError.forbidden('this role cannot reject an address');

    const body = await parseBody(c.req.raw, decideEmailCandidateSchema);

    if (!(await repo.workspaceHoldsPerson(db, personId, actor.workspaceId)))
      throw ApiError.notFound('person');
    const rejected = await rejectCandidate(db, {
      workspaceId: actor.workspaceId,
      personId,
      address: body.address,
      actorId: actor.userId,
    });

    return c.json({ rejected, personId });
  });

  /**
   * Proposes addresses across the workspace.
   *
   * Safe to re-run, and meant to be: each pass applies whatever has been
   * learned from confirmations since the last one, so a company's colleagues
   * sharpen from guesses into derivations as the operator works through them.
   */
  api.post('/enrichment/propose', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('this role cannot run enrichment');

    const result = await proposeAddresses(db, actor.workspaceId);

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'enrichment.proposed',
      entityKind: 'workspace',
      entityId: actor.workspaceId,
      detail: { ...result },
    });

    return c.json(result);
  });

  /**
   * Deletes a person and everything derived from them, leaving a suppression
   * tombstone so a later provider lookup cannot re-ingest them (PRD §17.3,
   * §47.16).
   */
  api.delete('/people/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const personId = c.req.param('id');

    const person = await repo.getPerson(db, personId);
    if (!person) throw ApiError.notFound('person');
    if (!(await repo.workspaceHoldsPerson(db, personId, actor.workspaceId)))
      throw ApiError.notFound('person');

    const matchKeys = await repo.suppressionKeysForPerson(db, personId);
    const suppressionId = newId('suppression');
    const stamp = now();

    await db.batch([
      {
        sql: `INSERT INTO suppression_entries (id, reason, scope, workspace_id, source, created_at)
              VALUES (?, 'customer_request', 'global', ?, 'privacy_request', ?)`,
        args: [suppressionId, actor.workspaceId, stamp],
      },
      ...matchKeys.map((key) => ({
        sql: `INSERT INTO suppression_keys (match_key, suppression_id, scope, workspace_id)
              VALUES (?, ?, 'global', NULL)`,
        args: [key, suppressionId],
      })),
      // Derived intelligence goes; the tombstone stays.
      { sql: 'DELETE FROM signals WHERE person_id = ?', args: [personId] },
      { sql: 'DELETE FROM scores WHERE person_id = ?', args: [personId] },
      { sql: 'DELETE FROM recommendations WHERE person_id = ?', args: [personId] },
      {
        sql: `DELETE FROM field_provenance WHERE entity_kind = 'person' AND entity_id = ?`,
        args: [personId],
      },
      { sql: 'DELETE FROM social_identities WHERE person_id = ?', args: [personId] },
      {
        sql: `UPDATE people SET status = 'deleted', outreach_eligible = 0,
              display_name = '[deleted]', first_name = NULL, last_name = NULL,
              current_title = NULL, location = NULL, updated_at = ? WHERE id = ?`,
        args: [stamp, personId],
      },
      { sql: 'DELETE FROM inbox_follow_ups WHERE person_id = ?', args: [personId] },
    ]);

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'person.deleted',
      entityKind: 'person',
      entityId: personId,
      detail: { suppressionId, matchKeys: matchKeys.length },
    });

    return c.json({ deleted: true, personId, suppressionId });
  });

  // ----------------------------------------------------- approval queue
  api.get('/recommendations', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const limit = clampLimit(c.req.query('limit'));

    // An unknown filter falls back to `all` rather than erroring: a stale
    // bookmark should show the queue, not a 400.
    const requested = c.req.query('filter');
    const filter = repo.isApprovalFilter(requested) ? requested : 'all';

    // The channel narrows the same set on a second axis. It is applied here
    // rather than in SQL because the network is already on every row, so the
    // page can switch channels without another round trip — the counts are
    // what has to come from the database, not the classification.
    const requestedChannel = c.req.query('channel');
    const channel = repo.isChannelFilter(requestedChannel) ? requestedChannel : 'all';

    const [rows, counts, usage, budgets] = await Promise.all([
      repo.listPendingRecommendations(db, actor.workspaceId, limit, filter),
      repo.approvalCounts(db, actor.workspaceId),
      repo.pendingAddressUsage(db, actor.workspaceId),
      repo.campaignBudgets(db, actor.workspaceId),
    ]);

    const holds = addressHolds(usage, budgets);

    const decorated = rows.map((row) => {
      const entry = holds.get(String((row as { id?: unknown }).id));
      return entry ? { ...row, hold: entry.hold } : row;
    });

    const recommendations =
      channel === 'all'
        ? decorated
        : decorated.filter((row) => {
            const network = (row as { network?: unknown }).network;
            return isNetwork(network) && channelForNetwork(network) === channel;
          });

    // `ready` counted drafts and nothing else, so a queue where every card was
    // behind a shared inbox on cooldown reported twenty-eight ready and
    // approved none of them. The tab now says how many of those are actually
    // approvable right now, and the held ones say why on the card.
    const held = [...holds.values()].filter((entry) => entry.hasDraft).length;

    return c.json({
      recommendations,
      // Every ready card is approvable: a held one is approved and sent when
      // its hold clears (approvals are never limited, 2026-10-26).
      counts: { ...counts, held, approvable: counts.buckets.ready },
      filter,
      channel,
    });
  });

  // ------------------------------------------------------- contact imports
  //
  // Three calls rather than one upload, because seventeen thousand rows is not
  // a request. The browser reads the file it already has, posts batches, and
  // finishes. Cleaning happens server-side on every row regardless: a client
  // that decides which rows are real is a client that can be told to lie.

  api.post('/contacts/imports', async (c) => {
    const actor = c.get('actor');

    if (!canApprove(actor)) throw ApiError.forbidden('importing contacts');

    const body = await parseBody(
      c.req.raw,
      z.object({
        filename: z.string().optional(),
        campaignId: z.string().optional(),
        /**
         * How these people came to be on the list. Required in practice
         * because it is the only moment the answer is cheap to capture, and
         * the thing a deliverability complaint actually asks for.
         */
        consentBasis: z.string().optional(),
        consentSource: z.string().optional(),
      }),
    );

    const importId = await startContactImport(c.get('db'), {
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      ...(body.filename ? { filename: body.filename } : {}),
      ...(body.campaignId ? { campaignId: body.campaignId } : {}),
      ...(body.consentBasis ? { consentBasis: body.consentBasis } : {}),
      ...(body.consentSource ? { consentSource: body.consentSource } : {}),
    });

    await repo.audit(c.get('db'), {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'contacts.import_started',
      entityKind: 'contact_import',
      entityId: importId,
      detail: { filename: body.filename, consentBasis: body.consentBasis ?? 'opt_in' },
    });

    return c.json({ importId }, 201);
  });

  api.post('/contacts/imports/:id/rows', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('importing contacts');

    const body = await parseBody(
      c.req.raw,
      z.object({
        startRow: z.number().int().nonnegative().optional(),
        rows: z
          .array(
            z.object({
              email: z.string().optional(),
              name: z.string().optional(),
              firstName: z.string().optional(),
              lastName: z.string().optional(),
              company: z.string().optional(),
              title: z.string().optional(),
              location: z.string().optional(),
              companyDomain: z.string().max(253).optional(),
              linkedinUrl: z.string().max(500).optional(),
              updatedAt: z.string().max(64).optional(),
            }),
          )
          .max(IMPORT_CHUNK_MAX),
      }),
    );

    const batch = await queryOne<{ workspace_id: string }>(
      db,
      'SELECT workspace_id FROM contact_imports WHERE id = ?',
      [c.req.param('id')],
    );

    // Scoped like every other read: an import id from another workspace is a
    // 404, not somebody else's list being appended to.
    if (!batch || batch.workspace_id !== actor.workspaceId) {
      throw ApiError.notFound('import');
    }

    const result = await importContactChunk(db, c.req.param('id'), body.rows, {
      ...(body.startRow === undefined ? {} : { startRow: body.startRow }),
    });

    return c.json(result);
  });

  /**
   * Closes the import and queues the enrichment.
   *
   * One job per person rather than one for the batch: seventeen thousand
   * lookups cannot happen inside a request, a single failure should cost one
   * person, and the worker already paces itself.
   */
  api.post('/contacts/imports/:id/finish', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('importing contacts');

    const importId = c.req.param('id');

    const batch = await queryOne<{ workspace_id: string; imported: number }>(
      db,
      'SELECT workspace_id, imported FROM contact_imports WHERE id = ?',
      [importId],
    );

    if (!batch || batch.workspace_id !== actor.workspaceId) throw ApiError.notFound('import');

    const body = await parseBody(c.req.raw, z.object({ enrich: z.boolean().optional() }));

    // Enrichment is *not* enqueued here, and that is the fix rather than an
    // omission. This used to write one job row per imported person: for a list
    // of seventeen thousand that is seventeen thousand inserts inside one HTTP
    // request, which is why finishing never returned.
    //
    // The set of people to look up is derivable — everyone with an imported
    // address and no `contact_enriched_at` — so the worker sweeps it instead.
    // Nothing needs to be written for that to start, and it resumes by itself
    // if this request never completes at all.
    if (body.enrich === false) {
      await db.execute({
        sql: `UPDATE people SET contact_enriched_at = ?
               WHERE contact_enriched_at IS NULL
                 AND id IN (SELECT person_id FROM person_consent WHERE import_id = ?)`,
        args: [now(), importId],
      });
    }

    await finishContactImport(db, importId);

    const waiting = await queryOne<{ n: number }>(
      db,
      `SELECT count(DISTINCT pe.person_id) AS n
         FROM person_emails pe
         JOIN people p ON p.id = pe.person_id
        WHERE pe.workspace_id = ? AND p.contact_enriched_at IS NULL AND p.status = 'active'`,
      [actor.workspaceId],
    );

    return c.json({ finished: true, awaitingEnrichment: Number(waiting?.n ?? 0) });
  });

  /** The batch, and what it could not use. */
  api.get('/contacts/imports/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const importId = c.req.param('id');

    const batch = await queryOne<Record<string, unknown>>(
      db,
      `SELECT id, filename, consent_basis, consent_source, total_rows, imported, merged,
              updated, rejected, skipped, flagged, status, created_at
         FROM contact_imports WHERE id = ? AND workspace_id = ?`,
      [importId, actor.workspaceId],
    );

    if (!batch) throw ApiError.notFound('import');

    // Grouped, plus a sample. "We dropped 900 rows" is not actionable; "412 of
    // them were placeholders, here are twenty" lets somebody fix the export.
    // The whole list, row by row, is GET .../report (CSV with ?format=csv).
    const [summary, sample] = await Promise.all([
      queryAll<{ outcome: string; reason: string; n: number }>(
        db,
        `SELECT outcome, reason, count(*) AS n FROM contact_import_rejects
          WHERE import_id = ? GROUP BY outcome, reason ORDER BY n DESC`,
        [importId],
      ),
      queryAll<{ row_number: number; email: string; reason: string; detail: string }>(
        db,
        `SELECT row_number, email, reason, detail FROM contact_import_rejects
          WHERE import_id = ? AND outcome = 'rejected' ORDER BY row_number LIMIT 50`,
        [importId],
      ),
    ]);

    const by = (outcome: string) =>
      summary
        .filter((row) => (row.outcome ?? 'rejected') === outcome)
        .map((row) => ({ reason: row.reason, n: Number(row.n) }));

    return c.json({
      import: batch,
      rejectsByReason: by('rejected'),
      skippedByReason: by('skipped'),
      flaggedByReason: by('flagged'),
      rejectSample: sample,
      reportUrl: `/api/v1/contacts/imports/${importId}/report?format=csv`,
    });
  });

  /** Every row that did not simply become a lead, and why: JSON, or CSV with ?format=csv. */
  api.get('/contacts/imports/:id/report', async (c) => {
    const actor = c.get('actor');
    const report = await importReport(c.get('db'), actor.workspaceId, c.req.param('id'));
    if (!report) throw ApiError.notFound('import');
    if (c.req.query('format') === 'csv') return importReportCsv(c, report);
    return c.json(report);
  });

  /**
   * Approves every card the policy engine still permits.
   *
   * A queue of two hundred cards is not reviewable one button at a time, and
   * most of what fills it is not a judgement call: `refresh_research` is an
   * internal action that costs nothing and that no prospect ever sees, yet it
   * took a human click each. This clears the queue in one request and reports
   * what it could not clear.
   *
   * Three properties this deliberately keeps:
   *
   *   - **The engine runs per card, unchanged.** Bulk approval is a loop over
   *     the same function the single-card route calls, not a faster path with
   *     the checks taken out. Everything the shared-inbox work established
   *     still holds — this cannot be used to mail thirty colleagues at one
   *     `support@`.
   *   - **Sequentially, never in parallel.** The address caps are counted from
   *     rows the previous approval wrote. Running these concurrently would let
   *     thirty cards all read a count of zero and all pass, which is precisely
   *     the spam the caps exist to stop. Slower is the point.
   *   - **A refusal is a result, not an error.** Held cards are counted and
   *     grouped by reason so the answer explains itself, rather than the first
   *     hold aborting the other hundred and ninety-nine.
   */
  api.post('/recommendations/approve-all', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('this role cannot approve outbound actions');
    await requireVerifiedEmail(db, actor);

    const body = await parseBody(
      c.req.raw,
      z.object({
        filter: z.string().optional(),
        channel: z.string().optional(),
        /**
         * Report what would happen and change nothing. Worth having on a
         * control that can send mail: the honest preview of "approve all" is
         * the thing a reviewer actually wants before pressing it.
         */
        dryRun: z.boolean().optional(),
        limit: z.number().int().positive().max(BULK_APPROVE_MAX).optional(),
        note: z.string().optional(),
        /**
         * Where the previous call stopped: how many still-pending cards, in
         * queue order, to step over. Returned as `cursor` by every call.
         */
        cursor: z.number().int().min(0).optional(),
      }),
    );

    const filter = repo.isApprovalFilter(body.filter) ? body.filter : 'all';
    const channel = repo.isChannelFilter(body.channel) ? body.channel : 'all';
    const limit = body.limit ?? BULK_APPROVE_MAX;
    const started = Date.now();

    // Held cards stay pending and keep their place at the top of the queue.
    // Reading one page of `limit` rows meant that once ~190 of the first 200
    // were held (cooldowns, shared inboxes), every press re-checked the same
    // held cards and never reached the ones below: production's queue did
    // exactly that on 2026-09-24. So this reads on past them, page by page,
    // until it has acted on `limit` cards, the queue ends, or the budget is
    // spent, and says where it stopped.
    //
    // The offset only advances over rows that are still pending afterwards.
    // An approved card leaves the pending set, so counting it would skip the
    // row that slid up into its place.
    let offset = body.cursor ?? 0;
    let scanned = 0;
    let exhausted = false;
    let acted = 0;
    const selected: Record<string, unknown>[] = [];

    let approved = 0;
    let sent = 0;
    let scheduled = 0;
    let researchQueued = 0;
    // Counted apart from both `approved` and `held`. Folding them into
    // `approved` would claim two hundred things happened when a human still
    // has to do each one; folding them into `held` is the bug this replaces,
    // where the preview read "Nothing here can be approved" over a queue of
    // work that only needed a person to press the button.
    let handoffs = 0;
    const holds = new Map<string, { reason: string; count: number }>();

    const outOfBudget = () =>
      acted >= limit ||
      scanned >= BULK_APPROVE_SCAN_MAX ||
      Date.now() - started >= BULK_APPROVE_TIME_BUDGET_MS;

    pages: while (!outOfBudget()) {
      const rows = await repo.listPendingRecommendations(
        db,
        actor.workspaceId,
        limit,
        filter,
        offset,
      );
      if (rows.length === 0) {
        exhausted = true;
        break;
      }

      // Rows of this page that will still be pending when it is done.
      let stayed = 0;

      for (const row of rows) {
        if (outOfBudget()) {
          // Everything not reached on this page is still pending, and the
          // next call starts at the first of them.
          offset += stayed;
          break pages;
        }
        scanned += 1;

        const network = (row as { network?: unknown }).network;
        if (channel !== 'all' && !(isNetwork(network) && channelForNetwork(network) === channel)) {
          stayed += 1;
          continue;
        }

        selected.push(row as Record<string, unknown>);
        const recommendation = row as unknown as repo.RecommendationRow;

        if (body.dryRun) {
          const decision = await handoffAwareDecision(
            db,
            actor,
            recommendation,
            options.mailer !== undefined,
          );

          // Nothing leaves the queue in a preview.
          stayed += 1;
          if (isExecutable(decision.decision, true)) {
            approved += 1;
            acted += 1;
          } else if (isHandoffDecision(decision)) {
            handoffs += 1;
            acted += 1;
          } else tallyHold(holds, decision.gate, decision.reason);

          continue;
        }

        const outcome = await approveRecommendation(db, options, actor, recommendation, {
          ...(body.note ? { note: body.note } : {}),
          allowHandoff: true,
        });

        if (!outcome.ok) {
          stayed += 1;
          tallyHold(holds, outcome.gate, outcome.reason);
          continue;
        }

        acted += 1;
        if (outcome.handoff) {
          handoffs += 1;
          continue;
        }

        approved += 1;
        if (outcome.delivery?.sent) sent += 1;
        if (outcome.scheduled?.queued) scheduled += 1;
        // Every mailbox was full: the email waits for tomorrow, which is a
        // schedule like any paced post rather than a failure.
        if (outcome.delivery?.deferredUntil) scheduled += 1;
        if (outcome.research?.queued) researchQueued += 1;
      }

      offset += stayed;
      if (rows.length < limit) {
        exhausted = true;
        break;
      }
    }

    const held = [...holds.values()].reduce((total, entry) => total + entry.count, 0);

    if (!body.dryRun) {
      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'recommendation.bulk_approved',
        entityKind: 'workspace',
        entityId: actor.workspaceId,
        detail: { attempted: selected.length, approved, handoffs, held, sent, filter, channel },
      });
    }

    return c.json({
      dryRun: body.dryRun === true,
      attempted: selected.length,
      approved,
      handoffs,
      held,
      sent,
      // X and LinkedIn posts queued to go out a few minutes apart.
      scheduled,
      researchQueued,
      // Grouped rather than one row per card: two hundred cards behind four
      // shared inboxes is four facts, not two hundred.
      holds: [...holds.entries()]
        .map(([gate, entry]) => ({ gate, reason: entry.reason, count: entry.count }))
        .sort((a, b) => b.count - a.count),
      // The queue is read a page at a time, so a full queue may need more than
      // one press. Saying so beats a button that looks like it did nothing.
      more: !exhausted,
      // Pass back as `cursor` to carry on from here rather than re-checking
      // the held cards at the top.
      cursor: offset,
      scanned,
    });
  });

  /**
   * Approving is where policy is enforced for real.
   *
   * The decision stored on the recommendation is a snapshot from generation
   * time; platform rules, feature flags, suppression and rate limits may all
   * have changed since. So the engine runs again here, against current state,
   * and an action row is only written if it still passes (PRD §20.9, §37).
   */
  api.post('/recommendations/:id/approve', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('this role cannot approve outbound actions');
    await requireVerifiedEmail(db, actor);

    const body = await parseBody(c.req.raw, approveRecommendationSchema);
    const recommendation = await repo.getRecommendation(db, actor.workspaceId, c.req.param('id'));
    if (!recommendation) throw ApiError.notFound('recommendation');

    if (recommendation.status !== 'pending') {
      throw ApiError.badRequest(`recommendation is already ${recommendation.status}`);
    }

    const outcome = await approveRecommendation(db, options, actor, recommendation, {
      editedBody: body.editedBody,
      note: body.note,
      allowHandoff: true,
      draftIfMissing: true,
    });

    if (!outcome.ok) {
      throw ApiError.policyDenied(outcome.reason, {
        decision: outcome.decision,
        gate: outcome.gate,
        policyVersion: outcome.policyVersion,
      });
    }

    return c.json({
      approved: true,
      approvalId: outcome.approvalId,
      actionId: outcome.actionId,
      policy: { decision: outcome.decision, policyVersion: outcome.policyVersion },
      ...(outcome.delivery ? { delivery: outcome.delivery } : {}),
      ...(outcome.scheduled ? { scheduled: outcome.scheduled } : {}),
      ...(outcome.research ? { research: outcome.research } : {}),
      ...(outcome.handoff ? { handoff: outcome.handoff } : {}),
    });
  });

  /**
   * Writes the missing drafts for a queue that has gone unreviewed.
   *
   * Drafting has only ever happened one card at a time, on request, so a queue
   * that filled faster than anyone clicked ends up as a wall of cards with
   * nothing written on them — which is what the approvals page had become: 74
   * pending recommendations, zero drafts.
   *
   * Bounded rather than exhaustive, and sequential rather than parallel. Each
   * card is a model call, so an unbounded version of this route is an
   * unbounded invoice; `limit` is what the caller is willing to spend and the
   * response says exactly what was written, refused and skipped.
   */
  api.post('/recommendations/drafts/backfill', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const body = await parseBody(c.req.raw, backfillDraftsSchema);

    if (!options.model) {
      throw new ApiError(
        503,
        'composer_unavailable',
        'no language model is configured; set ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY to enable drafting',
      );
    }

    // Only actions that put a message in front of a human. Most of a real
    // queue is `refresh_research` and friends, which have no message by
    // definition — production had 75 of those against 2 genuinely undrafted
    // emails, so an unfiltered version of this route would have spent 75 model
    // calls to write nothing and reported them all as refusals.
    const outbound = OUTBOUND_ACTION_KINDS.map(() => '?').join(', ');

    const pending = await queryAll<{ id: string }>(
      db,
      `SELECT r.id FROM recommendations r
        WHERE r.workspace_id = ? AND r.status IN ('pending', 'approved')
          AND r.action IN (${outbound})
          AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.recommendation_id = r.id)
     ORDER BY r.created_at ASC
        LIMIT ?`,
      [actor.workspaceId, ...OUTBOUND_ACTION_KINDS, body.limit],
    );

    const written: string[] = [];
    const withheld: { id: string; reason: string }[] = [];

    for (const row of pending) {
      // One failure is not the batch's failure. A model that refuses this card
      // will happily write the next, and stopping here would leave the queue
      // as empty as it was found.
      try {
        const result = await draftForRecommendation(db, options.model, row.id);
        if (result.ok) written.push(row.id);
        else withheld.push({ id: row.id, reason: result.reason ?? 'withheld' });
      } catch (error) {
        withheld.push({ id: row.id, reason: error instanceof Error ? error.message : 'failed' });
      }
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'drafts.backfilled',
      entityKind: 'workspace',
      entityId: actor.workspaceId,
      detail: { considered: pending.length, written: written.length, withheld: withheld.length },
    });

    return c.json({
      considered: pending.length,
      written: written.length,
      withheld,
    });
  });

  /**
   * Compose (or recompose) the message for a recommendation.
   *
   * Separate from generation because a draft is optional: the pipeline places
   * the card in the queue whether or not the composer produced anything, and
   * the reviewer can ask for one here. A refusal to write is a normal answer,
   * returned with the reason and the specific fragments that failed grounding
   * — the alternative is showing an invented message, which is worse.
   */
  api.post('/recommendations/:id/draft', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!options.model) {
      throw new ApiError(
        503,
        'composer_unavailable',
        'no language model is configured; set ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY to enable drafting',
      );
    }

    const recommendation = await repo.getRecommendation(db, actor.workspaceId, c.req.param('id'));
    if (!recommendation) throw ApiError.notFound('recommendation');

    // Recomposing replaces the previous draft; the writer asked for a rewrite.
    await db.execute({
      sql: 'DELETE FROM drafts WHERE recommendation_id = ? AND edited_by_user = 0',
      args: [recommendation.id],
    });

    const result = await draftForRecommendation(db, options.model, recommendation.id);

    if (!result.ok) {
      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'draft.withheld',
        entityKind: 'recommendation',
        entityId: recommendation.id,
        detail: { reason: result.reason, unsupported: result.unsupported ?? [] },
      });

      return c.json(
        {
          drafted: false,
          reason: result.reason,
          ...(result.unsupported ? { unsupported: result.unsupported } : {}),
        },
        200,
      );
    }

    const draft = await queryOne<{ body: string }>(db, 'SELECT body FROM drafts WHERE id = ?', [
      result.draftId!,
    ]);

    return c.json({ drafted: true, draftId: result.draftId, body: draft?.body });
  });

  api.post('/recommendations/:id/skip', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    const recommendation = await repo.getRecommendation(db, actor.workspaceId, c.req.param('id'));
    if (!recommendation) throw ApiError.notFound('recommendation');

    await db.batch([
      {
        sql: `INSERT INTO approvals (id, workspace_id, recommendation_id, decision, decided_by, decided_at)
              VALUES (?, ?, ?, 'skip', ?, ?)`,
        args: [newId('approval'), actor.workspaceId, recommendation.id, actor.userId, now()],
      },
      {
        sql: `UPDATE recommendations SET status = 'skipped' WHERE id = ?`,
        args: [recommendation.id],
      },
    ]);

    return c.json({ skipped: true });
  });

  api.post('/recommendations/:id/snooze', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const body = await parseBody(c.req.raw, snoozeRecommendationSchema);

    const recommendation = await repo.getRecommendation(db, actor.workspaceId, c.req.param('id'));
    if (!recommendation) throw ApiError.notFound('recommendation');

    await db.batch([
      {
        sql: `INSERT INTO approvals (id, workspace_id, recommendation_id, decision, decided_by,
              decided_at, snoozed_until) VALUES (?, ?, ?, 'snooze', ?, ?, ?)`,
        args: [
          newId('approval'),
          actor.workspaceId,
          recommendation.id,
          actor.userId,
          now(),
          body.until,
        ],
      },
      {
        sql: `UPDATE recommendations SET status = 'snoozed' WHERE id = ?`,
        args: [recommendation.id],
      },
    ]);

    return c.json({ snoozed: true, until: body.until });
  });

  // ------------------------------------------------------------- handoffs
  //
  // Approved work the product may not do itself, waiting for a person. Marking
  // one done is `POST /actions/:id/execute` with mode `manual`, the route that
  // has always recorded what a human did by hand; these two only list and
  // dismiss, so there is still exactly one way an action is completed.

  api.get('/handoffs', async (c) => {
    const actor = c.get('actor');
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 500);

    const handoffs = await listHandoffs(c.get('db'), actor.workspaceId, { limit });
    return c.json({ handoffs, more: handoffs.length === limit });
  });

  /**
   * Dismissing a hand-off: the reviewer approved it, then decided against it.
   *
   * Cancelled rather than deleted, because `actionCounts` already ignores a
   * cancelled action. A queued one counts against the prospect's weekly limit,
   * so a dismissed card left queued would keep that person unreachable for a
   * week on account of something nobody did.
   */
  api.post('/handoffs/:actionId/skip', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    const action = await repo.getAction(db, actor.workspaceId, c.req.param('actionId'));
    if (!action) throw ApiError.notFound('action');
    // Only a hand-off. An approved email waiting on its send is not this
    // route's to cancel; it has its own controls.
    if (action.mode !== 'manual') throw ApiError.badRequest('action is not a hand-off');
    if (action.status !== 'queued') {
      throw ApiError.badRequest(`action is already ${action.status}`);
    }

    await db.batch([
      {
        sql: `UPDATE actions SET status = 'cancelled' WHERE id = ? AND status = 'queued'`,
        args: [action.id],
      },
      {
        sql: `INSERT INTO approvals (id, workspace_id, recommendation_id, decision, decided_by, decided_at)
              VALUES (?, ?, ?, 'skip', ?, ?)`,
        args: [newId('approval'), actor.workspaceId, action.recommendation_id, actor.userId, now()],
      },
      {
        sql: `UPDATE recommendations SET status = 'skipped' WHERE id = ?`,
        args: [action.recommendation_id],
      },
    ]);

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'handoff.skipped',
      entityKind: 'action',
      entityId: action.id,
      detail: { recommendationId: action.recommendation_id },
    });

    return c.json({ skipped: true, actionId: action.id });
  });

  /** "Clear all": skip every pending hand-off and open link post (see clearManualPosts). */
  api.post('/manual-posts/clear', async (c) => {
    const actor = c.get('actor');
    if (!canApprove(actor)) throw ApiError.forbidden('clearing manual posts');
    const db = c.get('db');
    const cleared = await clearManualPosts(db, actor.workspaceId, actor.userId);
    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'manual_posts.cleared',
      entityKind: 'workspace',
      entityId: actor.workspaceId,
      detail: cleared,
    });
    return c.json({ cleared });
  });

  // -------------------------------------------------------------- actions
  api.get('/actions/:id', async (c) => {
    const actor = c.get('actor');
    const action = await repo.getAction(c.get('db'), actor.workspaceId, c.req.param('id'));
    if (!action) throw ApiError.notFound('action');
    return c.json({ action });
  });

  /**
   * Sends an approved action, or records that a human already did (PRD §27).
   *
   * Both meanings live here because both are real. An email goes out from the
   * workspace's mailbox; a LinkedIn message cannot and never will, so for that
   * the route records what the user did by hand. Which one happens is decided
   * by the channel and the requested mode, not by the caller's optimism.
   */
  api.post('/actions/:id/execute', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const body = await parseBody(c.req.raw, executeActionSchema);

    await requireVerifiedEmail(db, actor);

    const action = await repo.getAction(db, actor.workspaceId, c.req.param('id'));
    if (!action) throw ApiError.notFound('action');
    if (action.status === 'completed') throw ApiError.badRequest('action is already completed');

    // An email the product is meant to send, rather than one already sent
    // elsewhere. `deliverEmailAction` does all the bookkeeping the manual path
    // does below, plus the send itself.
    if (action.network === 'email' && body.mode === 'customer_managed') {
      const recommendation = await repo.getRecommendation(
        db,
        actor.workspaceId,
        action.recommendation_id,
      );
      if (!recommendation) throw ApiError.notFound('recommendation');

      const decision = await recheckPolicy(
        db,
        actor,
        recommendation,
        options.mailer !== undefined,
        action.id,
      );

      // Re-checked here as well as at approval: a suppression added in between
      // must stop the send, and this is the last moment it can.
      if (!isExecutable(decision.decision, true)) {
        throw ApiError.policyDenied(decision.reason, {
          decision: decision.decision,
          gate: decision.gate,
          policyVersion: decision.policyVersion,
        });
      }

      const delivery = await sendEmailAction(db, options, actor, action.id, decision.policyVersion);

      // Accepted, not failed: every mailbox is at today's cap, and the send
      // is queued for when they reset.
      if (delivery.deferredUntil) {
        return c.json(
          {
            executed: false,
            actionId: action.id,
            deferred: true,
            deferredUntil: delivery.deferredUntil,
            reason: delivery.reason,
          },
          202,
        );
      }

      if (!delivery.sent) {
        return c.json({ executed: false, actionId: action.id, reason: delivery.reason }, 502);
      }

      return c.json({ executed: true, actionId: action.id, sent: true, to: delivery.to });
    }

    // A public reply the product may actually post. Bluesky is currently the
    // only network where this branch is reachable: every other social action
    // in the capability matrix is `manual_only`, and falls through to the
    // hand-recorded path below.
    if (action.network === 'bluesky' && body.mode === 'customer_managed') {
      const recommendation = await repo.getRecommendation(
        db,
        actor.workspaceId,
        action.recommendation_id,
      );
      if (!recommendation) throw ApiError.notFound('recommendation');

      const decision = await recheckPolicy(db, actor, recommendation, false, action.id);

      if (!isExecutable(decision.decision, true)) {
        throw ApiError.policyDenied(decision.reason, {
          decision: decision.decision,
          gate: decision.gate,
          policyVersion: decision.policyVersion,
        });
      }

      const agent = await agentForWorkspace(db, actor.workspaceId, options.encryptionKey);
      if (!agent) {
        return c.json(
          {
            executed: false,
            actionId: action.id,
            reason: 'no Bluesky account is connected, so nothing can be posted',
          },
          502,
        );
      }

      const posted = await deliverBlueskyAction(
        { db, agent },
        {
          workspaceId: actor.workspaceId,
          actionId: action.id,
          actor: { actorKind: 'user', actorId: actor.userId },
          policyVersion: decision.policyVersion,
        },
      );

      if (!posted.sent) {
        return c.json({ executed: false, actionId: action.id, reason: posted.reason }, 502);
      }

      return c.json({ executed: true, actionId: action.id, sent: true, url: posted.url });
    }

    const stamp = now();

    // A message a human sent by hand still landed in someone's mailbox, so it
    // is recorded against the same address the automated path would have used.
    // Leaving it null here would let the queue offer that inbox again tomorrow
    // on the grounds that the product had never written to it.
    const manualContact =
      action.network === 'email'
        ? await repo.resolveContactAddress(db, action.person_id)
        : undefined;

    // Attributed to the campaign the card came from, as the automated path
    // does; a null here is a message no per-campaign number can see.
    const manualRecommendation = await repo.getRecommendation(
      db,
      actor.workspaceId,
      action.recommendation_id,
    );

    await db.batch([
      {
        sql: `UPDATE actions SET status = 'completed', mode = ?, external_url = ?, executed_at = ?
               WHERE id = ?`,
        args: [body.mode, body.externalUrl ?? null, stamp, action.id],
      },
      {
        sql: `INSERT INTO interactions (id, workspace_id, person_id, campaign_id, action_id, network,
              direction, state, contact_address, shared_inbox, occurred_at, recorded_at)
              VALUES (?, ?, ?, ?, ?, ?, 'outbound', 'contacted', ?, ?, ?, ?)`,
        args: [
          newId('interaction'),
          actor.workspaceId,
          action.person_id,
          manualRecommendation?.campaign_id ?? null,
          action.id,
          action.network,
          manualContact?.address ?? null,
          manualContact?.shared ? 1 : 0,
          stamp,
          stamp,
        ],
      },
      {
        sql: `UPDATE recommendations SET status = 'executed' WHERE id = ?`,
        args: [action.recommendation_id],
      },
    ]);

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'action.executed',
      entityKind: 'action',
      entityId: action.id,
      detail: { mode: body.mode },
    });

    await emitWebhookEvent(db, actor.workspaceId, 'action.sent', {
      actionId: action.id,
      recommendationId: action.recommendation_id,
      personId: action.person_id,
      campaignId: manualRecommendation?.campaign_id ?? null,
      network: action.network,
      mode: body.mode,
      ...(body.externalUrl ? { url: body.externalUrl } : {}),
      sentAt: stamp,
    });

    return c.json({ executed: true, actionId: action.id });
  });

  // ------------------------------------------------------------- analytics
  /**
   * The funnel, plus the headline numbers above it (PRD §25).
   *
   * Stage counts come from the event log rather than the current-status
   * column, which is the only way "how many ever reached Contacted" is
   * answerable at all — see `lead_stage_events`.
   */
  api.get('/analytics', async (c) => {
    const actor = c.get('actor');
    const campaignId = c.req.query('campaignId');

    const [analytics, funnel] = await Promise.all([
      workspaceAnalytics(c.get('db'), actor.workspaceId),
      campaignId
        ? campaignFunnel(c.get('db'), { workspaceId: actor.workspaceId, campaignId })
        : undefined,
    ]);

    // A campaign-scoped request still gets the workspace headline numbers, so
    // the page has one request rather than two.
    return c.json({ ...analytics, ...(funnel ? { funnel } : {}) });
  });

  /** One row per lead, each a sequence of dated stage segments. */
  api.get('/analytics/timeline', async (c) => {
    const actor = c.get('actor');
    const campaignId = c.req.query('campaignId');

    const leads = await leadTimeline(c.get('db'), {
      workspaceId: actor.workspaceId,
      ...(campaignId ? { campaignId } : {}),
      limit: clampLimit(c.req.query('limit')),
    });

    return c.json({ leads });
  });

  // ------------------------------------------------------------------ rules
  //
  // If this happens, do that. What a rule may *do* is the design decision: it
  // can enrol somebody on a plan, tell a human, suppress, or move a lead — and
  // nothing else. There is no send action, because an action that reaches the
  // wire would carry its own opinion about whether it is allowed, and then the
  // product has two policy engines and the quieter one wins.

  api.get('/rules', async (c) => {
    const actor = c.get('actor');
    const rows = await queryAll(
      c.get('db'),
      `SELECT r.id, r.name, r.trigger, r.action, r.enabled, r.campaign_id, r.created_at,
              (SELECT count(*) FROM rule_runs rr WHERE rr.rule_id = r.id) AS fired,
              (SELECT count(*) FROM rule_runs rr
                WHERE rr.rule_id = r.id AND rr.outcome = 'applied') AS applied
         FROM automation_rules r
        WHERE r.workspace_id = ?
     ORDER BY r.created_at DESC`,
      [actor.workspaceId],
    );

    return c.json({ rules: rows });
  });

  api.post('/rules', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('creating a rule');

    const body = safeJson(await c.req.raw.text());
    const config = (
      typeof body.config === 'object' && body.config !== null ? body.config : {}
    ) as Record<string, unknown>;

    const problems = validateRule({
      name: typeof body.name === 'string' ? body.name : '',
      trigger: String(body.trigger ?? ''),
      action: String(body.action ?? ''),
      config: config as never,
    });

    if (problems.length > 0) {
      throw ApiError.badRequest('That rule cannot run.', {
        rule: problems.map((p) => p.message),
      });
    }

    const id = await createRule(db, {
      workspaceId: actor.workspaceId,
      ...(typeof body.campaignId === 'string' ? { campaignId: body.campaignId } : {}),
      name: String(body.name),
      trigger: String(body.trigger) as never,
      condition: (typeof body.condition === 'object' && body.condition !== null
        ? body.condition
        : {}) as never,
      action: String(body.action) as never,
      config: config as never,
      enabled: body.enabled !== false,
    });

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'rule.created',
      entityKind: 'campaign',
      entityId: id,
      detail: { trigger: body.trigger, action: body.action },
    });

    return c.json({ ruleId: id }, 201);
  });

  api.patch('/rules/:id', async (c) => {
    const actor = c.get('actor');
    if (!canApprove(actor)) throw ApiError.forbidden('changing a rule');

    const body = safeJson(await c.req.raw.text());
    const changed = await setRuleEnabled(
      c.get('db'),
      actor.workspaceId,
      c.req.param('id'),
      body.enabled !== false,
    );

    if (!changed) throw ApiError.notFound('rule');
    return c.json({ enabled: body.enabled !== false });
  });

  /**
   * What a rule actually did, which is not the same as how often it fired.
   *
   * A rule that matches constantly and is refused every time looks identical
   * to a working one from a counter, and is the most common way an automation
   * quietly stops mattering.
   */
  api.get('/rules/:id/runs', async (c) => {
    const actor = c.get('actor');
    const rows = await queryAll(
      c.get('db'),
      `SELECT person_id, outcome, detail, occurred_at
         FROM rule_runs WHERE rule_id = ? AND workspace_id = ?
     ORDER BY occurred_at DESC LIMIT 100`,
      [c.req.param('id'), actor.workspaceId],
    );

    return c.json({ runs: rows });
  });

  // ------------------------------------------------------- research grids
  //
  // N questions across M prospects, answered into a table. A batch rather than
  // a chat box: the cost is knowable before it runs and the progress is a
  // fraction, both of which matter when model spend is the real COGS.

  api.get('/grids', async (c) => {
    const actor = c.get('actor');
    const rows = await queryAll(
      c.get('db'),
      `SELECT id, name, status, cells_total, cells_done, campaign_id, created_at, completed_at
         FROM research_grids WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100`,
      [actor.workspaceId],
    );

    return c.json({ grids: rows });
  });

  api.get('/grids/:id', async (c) => {
    const actor = c.get('actor');
    const grid = await readResearchGrid(c.get('db'), actor.workspaceId, c.req.param('id'));
    if (!grid) throw ApiError.notFound('grid');

    return c.json(grid);
  });

  api.post('/grids', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('running research');

    const body = safeJson(await c.req.raw.text());
    const questions = Array.isArray(body.questions) ? body.questions.map(String) : [];
    const personIds = Array.isArray(body.personIds) ? body.personIds.map(String) : [];

    const created = await createResearchGrid(db, {
      workspaceId: actor.workspaceId,
      ...(typeof body.campaignId === 'string' ? { campaignId: body.campaignId } : {}),
      name: typeof body.name === 'string' ? body.name : '',
      questions,
      personIds,
    });

    if (!created.created) throw ApiError.badRequest(created.reason);

    return c.json(
      { gridId: created.gridId, questions: created.questions, cells: created.cells },
      201,
    );
  });

  /**
   * Answers as many outstanding cells as one call allows.
   *
   * Explicitly driven rather than run on a timer. A grid is the one place in
   * the product where a user can spend a lot of model budget in one action, so
   * it advances when somebody asks it to and reports how far it got.
   */
  api.post('/grids/:id/run', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('running research');
    if (!options.model) {
      throw ApiError.badRequest('This deployment has no model configured, so a grid cannot run.');
    }

    const body = safeJson(await c.req.raw.text());
    const limit =
      typeof body.limit === 'number' ? Math.min(Math.max(body.limit, 1), 200) : undefined;

    try {
      const result = await runResearchGrid(
        { db, model: options.model, ...(limit === undefined ? {} : { limit }) },
        actor.workspaceId,
        c.req.param('id'),
      );

      return c.json(result);
    } catch {
      throw ApiError.notFound('grid');
    }
  });

  // ----------------------------------------------------------- playbooks
  //
  // Worked examples that happen to be executable. The empty campaign form is
  // this product's hardest screen, and everything downstream works well only
  // once a campaign describes a real market and a real trigger.

  api.get('/playbooks', (c) =>
    c.json({
      playbooks: PLAYBOOKS.map((playbook) => ({
        slug: playbook.slug,
        name: playbook.name,
        summary: playbook.summary,
        audience: playbook.audience,
        steps: playbook.steps.length,
        durationHours: playbookDurationHours(playbook),
        gridQuestions: playbook.gridQuestions,
      })),
    }),
  );

  api.get('/playbooks/:slug', (c) => {
    const playbook = playbookBySlug(c.req.param('slug'));
    if (!playbook) throw ApiError.notFound('playbook');
    return c.json({ playbook });
  });

  /**
   * Turns a play into a real cadence this workspace owns.
   *
   * A copy, not a reference. Once instantiated the steps belong to the
   * workspace and can be edited freely — a play that kept editing itself when
   * the library changed would rewrite a campaign somebody is already running.
   */
  api.post('/playbooks/:slug/use', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('creating a cadence');

    const playbook = playbookBySlug(c.req.param('slug'));
    if (!playbook) throw ApiError.notFound('playbook');

    const body = safeJson(await c.req.raw.text());

    const created = await createCadence(db, {
      workspaceId: actor.workspaceId,
      ...(typeof body.campaignId === 'string' ? { campaignId: body.campaignId } : {}),
      name: playbook.name,
      status: 'draft',
      steps: playbook.steps.map((step, index) => ({
        position: index,
        network: step.network,
        action: step.action,
        delayHours: step.delayHours,
        stopOnReply: true,
        intent: step.intent,
      })),
    });

    if (!created.created) {
      throw ApiError.badRequest('That playbook is not runnable.', {
        steps: created.problems.map((p) => p.message),
      });
    }

    return c.json(
      { cadenceId: created.cadenceId, intake: playbook.intake, keywords: playbook.keywords },
      201,
    );
  });

  // -------------------------------------------------------------- cadences
  //
  // A plan of touches over time. The steps say what to do and where; whether
  // any given step may be automated is decided by the policy engine when it
  // falls due, not here and not when the plan was written.

  api.get('/cadences', async (c) => {
    const actor = c.get('actor');
    const rows = await queryAll<{
      id: string;
      name: string;
      status: string;
      campaign_id: string | null;
      steps: number;
      active_enrollments: number;
    }>(
      c.get('db'),
      `SELECT c.id, c.name, c.status, c.campaign_id,
              (SELECT count(*) FROM cadence_steps s WHERE s.cadence_id = c.id) AS steps,
              (SELECT count(*) FROM cadence_enrollments e
                WHERE e.cadence_id = c.id AND e.status = 'active') AS active_enrollments
         FROM cadences c
        WHERE c.workspace_id = ?
     ORDER BY c.created_at DESC`,
      [actor.workspaceId],
    );

    return c.json({ cadences: rows });
  });

  api.get('/cadences/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const id = c.req.param('id');

    const cadence = await queryOne<{
      id: string;
      name: string;
      status: string;
      campaign_id: string | null;
    }>(db, 'SELECT id, name, status, campaign_id FROM cadences WHERE id = ? AND workspace_id = ?', [
      id,
      actor.workspaceId,
    ]);
    if (!cadence) throw ApiError.notFound('cadence');

    const rows = await queryAll<Record<string, unknown> & { variants_json: string | null }>(
      db,
      `SELECT position, network, action, delay_hours, stop_on_reply, intent, variants_json,
              coalesce(run_condition, 'always') AS condition,
              wait_for_acceptance_hours
         FROM cadence_steps WHERE cadence_id = ? ORDER BY position`,
      [id],
    );

    const steps = rows.map(({ variants_json, ...step }) => ({
      ...step,
      variants: parseStringArray(variants_json),
    }));

    return c.json({ cadence, steps });
  });

  /**
   * How each arm of each tested step is doing.
   *
   * Counts people, not messages, at every stage — a person who clicked three
   * links clicked once. `replied` is a reply recorded after that step's action
   * went out, so an answer to step one is not credited to step three's arm.
   * Opens are reported for completeness and labelled for what they are: Apple
   * Mail fetches every image on delivery, so `opened` is an upper bound.
   */
  api.get('/cadences/:id/variants', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const id = c.req.param('id');

    const cadence = await queryOne<{ id: string }>(
      db,
      'SELECT id FROM cadences WHERE id = ? AND workspace_id = ?',
      [id, actor.workspaceId],
    );
    if (!cadence) throw ApiError.notFound('cadence');

    const stats = await variantStats(db, actor.workspaceId, id);
    const decided = await abResults(db, actor.workspaceId, { cadenceId: id });

    return c.json({
      variants: stats.map((row) => ({
        ...row,
        replyRate: row.sent > 0 ? Math.round((row.replied / row.sent) * 1000) / 1000 : null,
      })),
      // Tests already decided: the winner became the step's intent. A step is
      // decided once every arm has 50+ sends and the leader is ahead at 95%,
      // or every arm has 200+ (then the best wins, a tie keeps A).
      decided,
    });
  });

  // ------------------------------------------------------------- planner
  //
  // The Outreach Planner: this month's plays (from Hunter's 12-month planner)
  // launched per product by the worker on the first sweep of each month.

  /** This month's plan, next month's, and what was launched per product. */
  api.get('/planner', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    return c.json(await plannerOverview(db, actor.workspaceId));
  });

  /** All twelve months: buying mode, benchmark, plays and their angles. */
  api.get('/planner/year', (c) => c.json({ months: plannerYear() }));

  /** Turns the planner on or off for one product. */
  api.put('/planner/offerings/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('changing the planner');
    const body = safeJson(await c.req.raw.text());
    if (typeof body.enabled !== 'boolean') {
      throw ApiError.badRequest('enabled must be true or false');
    }
    const changed = await setPlannerEnabled(db, actor.workspaceId, c.req.param('id'), body.enabled);
    if (!changed) throw ApiError.notFound('product');
    return c.json({ offeringId: c.req.param('id'), enabled: body.enabled });
  });

  /**
   * Runs this month's plays now rather than on the next sweep. Idempotent:
   * a play already launched this month is not launched again.
   */
  api.post('/planner/run', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('running the planner');
    const launched = await runPlanner({ db }, actor.workspaceId);
    return c.json({ launched });
  });

  /**
   * What the news list sources found: newly funded companies, new leaders
   * and conference pages, each with the campaign it was crawled into.
   */
  api.get('/list-sources', async (c) => {
    const actor = c.get('actor');
    const kind = c.req.query('kind');
    return c.json({
      items: await recentListSourceItems(c.get('db'), actor.workspaceId, {
        ...(kind ? { kind } : {}),
        limit: Math.min(Number(c.req.query('limit') ?? 100) || 100, 500),
      }),
    });
  });

  /** Every decided A/B test in the workspace, newest first. */
  api.get('/ab-results', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    return c.json({ results: await abResults(db, actor.workspaceId, { limit: 100 }) });
  });

  api.post('/cadences', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('creating a cadence');

    const body = safeJson(await c.req.raw.text());
    if (actor.credential === 'device' && body.status === 'active')
      throw ApiError.forbidden('device tokens cannot activate cadences');
    if (body.status === 'active') refuseUnattended(actor, 'activating a plan');
    const steps = Array.isArray(body.steps) ? body.steps : [];

    const result = await createCadence(db, {
      workspaceId: actor.workspaceId,
      ...(typeof body.campaignId === 'string' ? { campaignId: body.campaignId } : {}),
      name: typeof body.name === 'string' ? body.name : '',
      status: body.status === 'active' ? 'active' : 'draft',
      steps: steps.map((raw: Record<string, unknown>, index: number) => ({
        position: typeof raw.position === 'number' ? raw.position : index,
        network: String(raw.network ?? ''),
        action: String(raw.action ?? ''),
        delayHours: typeof raw.delayHours === 'number' ? raw.delayHours : 0,
        // Defaults on. Continuing to send a planned sequence at somebody who
        // has answered is the most bot-like thing this product could do.
        stopOnReply: raw.stopOnReply !== false,
        ...(typeof raw.intent === 'string' ? { intent: raw.intent } : {}),
        // Passed through as given; `validateCadence` refuses an unknown
        // condition or a bad window with a sentence, which is more use to
        // the caller than a silently dropped field.
        ...(typeof raw.condition === 'string' && raw.condition !== ''
          ? { condition: raw.condition }
          : {}),
        ...(raw.waitForAcceptanceHours !== undefined && raw.waitForAcceptanceHours !== null
          ? { waitForAcceptanceHours: Number(raw.waitForAcceptanceHours) }
          : {}),
        ...(Array.isArray(raw.variants) ? { variants: raw.variants.map(String) } : {}),
      })) as never,
    });

    if (!result.created) {
      throw ApiError.badRequest('That is not a runnable plan.', {
        steps: result.problems.map((p) => p.message),
      });
    }

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'cadence.created',
      entityKind: 'campaign',
      entityId: result.cadenceId,
      detail: { steps: steps.length },
    });

    return c.json({ cadenceId: result.cadenceId }, 201);
  });

  api.patch('/cadences/:id', async (c) => {
    const actor = c.get('actor');
    if (!canApprove(actor)) throw ApiError.forbidden('changing a cadence');

    const body = safeJson(await c.req.raw.text());
    const status = String(body.status ?? '');
    if (!CADENCE_STATUSES.includes(status as never)) {
      throw ApiError.badRequest('Unknown cadence status.', { status: [status] });
    }

    const changed = await setCadenceStatus(
      c.get('db'),
      actor.workspaceId,
      c.req.param('id'),
      status as never,
    );
    if (!changed) throw ApiError.notFound('cadence');

    return c.json({ status });
  });

  /**
   * Puts one prospect on a cadence.
   *
   * Refusals come back as 409 rather than 400: "they are already on this
   * cadence" is a fact about the world rather than a malformed request, and a
   * client retrying a double-tap should be able to tell the two apart.
   */
  api.post('/cadences/:id/enroll', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('enrolling a prospect');
    await requireVerifiedEmail(db, actor);

    const body = safeJson(await c.req.raw.text());
    const personId = String(body.personId ?? '');
    const campaignId = String(body.campaignId ?? '');

    if (!personId || !campaignId) {
      throw ApiError.badRequest('A person and a campaign are both required.');
    }

    const person = await repo.getPerson(db, personId);
    if (!person) throw ApiError.notFound('person');

    const result = await enrollInCadence(db, {
      cadenceId: c.req.param('id'),
      workspaceId: actor.workspaceId,
      campaignId,
      personId,
    });

    if (!result.enrolled) return c.json({ enrolled: false, reason: result.reason }, 409);

    return c.json({
      enrolled: true,
      enrollmentId: result.enrollmentId,
      firstDueAt: result.firstDueAt,
    });
  });

  api.get('/cadences/:id/enrollments', async (c) => {
    const actor = c.get('actor');
    const rows = await queryAll(
      c.get('db'),
      `SELECT e.id, e.person_id, p.display_name, e.status, e.current_step,
              e.next_due_at, e.stopped_reason, e.enrolled_at
         FROM cadence_enrollments e
         JOIN people p ON p.id = e.person_id
        WHERE e.cadence_id = ? AND e.workspace_id = ?
     ORDER BY e.enrolled_at DESC
        LIMIT 200`,
      [c.req.param('id'), actor.workspaceId],
    );

    return c.json({ enrollments: rows });
  });

  /**
   * What each step actually did, per enrollment.
   *
   * The `outcome` column is the answer to the question this product exists to
   * answer honestly: a plan whose social steps are all `manual` is working as
   * designed, and one whose steps are all `skipped` is not, and those look
   * identical from a progress bar.
   */
  api.get('/enrollments/:id/runs', async (c) => {
    const actor = c.get('actor');
    const rows = await queryAll(
      c.get('db'),
      `SELECT step_position, network, action, outcome, policy_decision, policy_gate,
              recommendation_id, detail, occurred_at
         FROM cadence_step_runs
        WHERE enrollment_id = ? AND workspace_id = ?
     ORDER BY occurred_at`,
      [c.req.param('id'), actor.workspaceId],
    );

    return c.json({ runs: rows });
  });

  api.post('/enrollments/:id/stop', async (c) => {
    const actor = c.get('actor');
    if (!canApprove(actor)) throw ApiError.forbidden('stopping an enrollment');

    const body = safeJson(await c.req.raw.text());
    const stopped = await stopEnrollment(
      c.get('db'),
      actor.workspaceId,
      c.req.param('id'),
      typeof body.reason === 'string' ? body.reason : 'stopped by hand',
    );

    if (!stopped) throw ApiError.notFound('enrollment');
    return c.json({ stopped: true });
  });

  // -------------------------------------------------------------- settings
  api.get('/settings', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const settings = await loadNotifySettings(db, actor.workspaceId);
    const address = await notifyAddress(db, actor.workspaceId, settings);

    const cap = await queryOne<{
      autopilot_daily_cap: number;
      reply_to_email: string | null;
      track_links: number | null;
      tracking_origin: string | null;
      track_opens: number | null;
      booking_url: string | null;
      bluesky_autopilot: number | null;
    }>(
      db,
      `SELECT autopilot_daily_cap, reply_to_email, track_links, tracking_origin, track_opens,
              booking_url, bluesky_autopilot
         FROM workspace_settings WHERE workspace_id = ?`,
      [actor.workspaceId],
    );

    return c.json({
      notifyEmail: settings.notify_email,
      // What mail would actually go to right now, resolved through the owner
      // fallback. Without this the settings page can only show an empty box
      // and leave the user unsure whether anything is configured at all.
      effectiveNotifyEmail: address ?? null,
      instantAlerts: settings.instant_alerts === 1,
      dailyDigest: settings.daily_digest === 1,
      digestHourUtc: settings.digest_hour_utc,
      alertMinOpportunity: settings.alert_min_opportunity,
      autopilotDailyCap: cap?.autopilot_daily_cap ?? 25,
      replyToEmail: cap?.reply_to_email ?? null,
      trackLinks: (cap?.track_links ?? 0) === 1,
      trackingOrigin: cap?.tracking_origin ?? null,
      trackOpens: (cap?.track_opens ?? 0) === 1,
      // Sent with every answer to an interested reply.
      bookingUrl: cap?.booking_url ?? null,
      // Autopilot follows and replies on Bluesky, under its own caps.
      blueskyAutopilot: (cap?.bluesky_autopilot ?? 0) === 1,
      // Where tracked links would actually point if switched on. The setting
      // alone is not enough to tell a user whether tracking will work, since
      // an unset origin falls back to the service's own APP_URL.
      effectiveTrackingOrigin: cap?.tracking_origin ?? options.appUrl ?? null,
      lastDigestSentOn: settings.last_digest_sent_on,
      notificationMailerConfigured: Boolean(options.mailer),
    });
  });

  api.put('/settings', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('changing workspace settings');

    const body = safeJson(await c.req.raw.text());

    // Absent leaves the link alone; null or "" clears it; anything else must
    // be an https URL, since it goes into messages under the workspace's name.
    let bookingUrl: string | null | undefined;
    if (body.bookingUrl === null || body.bookingUrl === '') bookingUrl = null;
    else if (body.bookingUrl !== undefined) {
      bookingUrl = normaliseBookingUrl(String(body.bookingUrl));
      if (!bookingUrl) throw ApiError.badRequest('bookingUrl must be an https link');
    }

    await saveWorkspaceSettings(db, actor.workspaceId, {
      ...(bookingUrl === undefined ? {} : { bookingUrl }),
      ...(typeof body.blueskyAutopilot === 'boolean'
        ? { blueskyAutopilot: body.blueskyAutopilot }
        : {}),
      ...(body.notifyEmail === undefined
        ? {}
        : { notifyEmail: body.notifyEmail === null ? null : String(body.notifyEmail) }),
      ...(body.replyToEmail === undefined
        ? {}
        : { replyToEmail: body.replyToEmail === null ? null : String(body.replyToEmail) }),
      instantAlerts: body.instantAlerts !== false,
      dailyDigest: body.dailyDigest !== false,
      ...(body.digestHourUtc === undefined ? {} : { digestHourUtc: Number(body.digestHourUtc) }),
      ...(body.alertMinOpportunity === undefined
        ? {}
        : { alertMinOpportunity: Number(body.alertMinOpportunity) }),
      ...(body.autopilotDailyCap === undefined
        ? {}
        : { autopilotDailyCap: Number(body.autopilotDailyCap) }),
      // PUT replaces the whole settings document, so an absent `trackLinks`
      // means off — the same full-state rule the alert toggles above follow.
      // For an opt-in that is also the safe direction to be wrong in.
      trackLinks: body.trackLinks === true,
      trackOpens: body.trackOpens === true,
      ...(body.trackingOrigin === undefined
        ? {}
        : { trackingOrigin: body.trackingOrigin === null ? null : String(body.trackingOrigin) }),
    });

    return c.json({ saved: true });
  });

  // --------------------------------------------------------------- senders
  //
  // Every sending account the workspace has connected — mailboxes, LinkedIn
  // sessions, X accounts — with what each may send today and how far through
  // its warm-up it is. Connecting happens through the per-network routes
  // below; this is where a pool is watched and tuned.

  api.get('/senders', async (c) => {
    const actor = c.get('actor');
    return c.json({ senders: await listSenders(c.get('db'), actor.workspaceId) });
  });

  /**
   * Changes one account: its label, its daily cap, whether it is paused, and
   * whether it is warming up. Approver-only, like connecting one, because a
   * raised cap or a resumed mailbox changes what goes out under the
   * workspace's name.
   */
  api.patch('/senders/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('changing a sending account');

    const body = await parseBody(c.req.raw, updateSenderSchema);
    const paused = body.status === undefined ? body.paused : body.status === 'paused';

    try {
      const sender = await updateSender(db, actor.workspaceId, c.req.param('id'), {
        ...(body.label === undefined ? {} : { label: body.label }),
        ...(body.dailyCap === undefined ? {} : { dailyCap: body.dailyCap }),
        ...(paused === undefined ? {} : { paused }),
        ...(body.warmup === undefined ? {} : { warmup: body.warmup }),
      });

      if (body.warmupNetwork !== undefined) {
        if (sender.network !== 'email') {
          throw ApiError.badRequest('only a mailbox can join the warm-up network');
        }
        await setWarmupNetwork(db, sender.id, body.warmupNetwork);
      }

      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'sender.updated',
        entityKind: 'integration_account',
        entityId: sender.id,
        detail: { network: sender.network, changes: body },
      });

      return c.json({ sender });
    } catch (error) {
      if (error instanceof SenderPoolError) {
        if (error.code === 'not_found') throw ApiError.notFound('sender');
        throw ApiError.badRequest(error.message);
      }
      throw error;
    }
  });

  /** Removes one account from the pool, leaving the others connected. */
  api.delete('/senders/:id', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('removing a sending account');

    const removed = await removeSender(db, actor.workspaceId, c.req.param('id'));
    if (!removed) throw ApiError.notFound('sender');

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'integration.disconnected',
      entityKind: 'integration_account',
      entityId: c.req.param('id'),
      detail: { sender: true },
    });

    return c.json({ removed: true });
  });

  // ------------------------------------------------------------- mailboxes
  //
  // The email half of the pool, as the Mailboxes page shows it: each address
  // with its provider, health score, bounce risk and whether its replies are
  // read. Adding one still goes through PUT /integrations/email, which logs
  // in (SMTP and IMAP) before storing anything; pause, cap, warm-up and
  // remove are the /senders routes above.

  api.get('/mailboxes', async (c) => {
    const actor = c.get('actor');
    const result = await listMailboxes(c.get('db'), actor.workspaceId);
    return c.json({
      ...result,
      canConnect: options.encryptionKey !== undefined,
      platformFallback: options.mailer !== undefined,
      presets: SMTP_PRESETS,
    });
  });

  /**
   * Turns an address into its servers, so adding a mailbox asks for nothing
   * but the address and its password. Public DNS and Mozilla's ISPDB only:
   * no request goes to a host the caller chose.
   */
  api.post('/mailboxes/detect', async (c) => {
    const body = await parseBody(c.req.raw, detectMailboxSchema);
    try {
      return c.json({ detected: await detectMailbox(body.email) });
    } catch (error) {
      if (error instanceof MailboxDetectError) throw ApiError.badRequest(error.message);
      throw error;
    }
  });

  /** SPF, DKIM, DMARC and MX for the domain one mailbox sends from. */
  api.get('/mailboxes/:id/dns', async (c) => {
    const actor = c.get('actor');
    const report = await mailboxDns(c.get('db'), actor.workspaceId, c.req.param('id'), {
      forwardEmailApiToken: process.env.FORWARDEMAIL_API_TOKEN,
    });
    if (!report) throw ApiError.notFound('mailbox');
    return c.json({ dns: report });
  });

  // ---------------------------------------------------------- integrations
  //
  // The mailboxes outreach is sent from. Connecting a new address adds it to
  // the workspace's pool; reconnecting one already there replaces its
  // password. They are the only thing standing between a drafted message and
  // a delivered one.

  api.get('/integrations/email', async (c) => {
    const actor = c.get('actor');
    const summary = await emailAccountSummary(c.get('db'), actor.workspaceId);

    return c.json({
      account: summary,
      // Whether a mailbox *could* be connected, so the form can say what is
      // missing instead of failing on submit.
      canConnect: options.encryptionKey !== undefined,
      // The platform sender still works when no mailbox is connected. Saying
      // so stops "not connected" reading as "nothing can be sent".
      platformFallback: options.mailer !== undefined,
      presets: SMTP_PRESETS,
    });
  });

  /**
   * The workspace's Bluesky account.
   *
   * The only social network the product can currently act on, so the only one
   * with a credential worth holding. Everything else in the capability matrix
   * is `manual_only`, where a stored password would buy nothing except risk.
   */
  api.get('/integrations/bluesky', async (c) => {
    const actor = c.get('actor');
    return c.json({
      account: await blueskyAccountSummary(c.get('db'), actor.workspaceId),
      canConnect: options.encryptionKey !== undefined,
    });
  });

  api.put('/integrations/bluesky', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('connecting a Bluesky account');
    await requireVerifiedEmail(db, actor);

    if (!options.encryptionKey) {
      throw ApiError.badRequest(
        'This deployment has no encryption key, so a credential cannot be stored.',
      );
    }

    const body = safeJson(await c.req.raw.text());
    const identifier = String(body.identifier ?? '').trim();
    const appPassword = String(body.appPassword ?? '').trim();

    if (!identifier || !appPassword) {
      throw ApiError.badRequest('A handle and an app password are both required.');
    }

    try {
      const account = await connectBlueskyAccount(db, {
        workspaceId: actor.workspaceId,
        identifier,
        appPassword,
        encryptionKey: options.encryptionKey,
        verify: body.skipVerification !== true,
      });

      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'integration.connected',
        entityKind: 'workspace',
        entityId: actor.workspaceId,
        // The handle is recorded; the app password is not, here or anywhere.
        detail: { network: 'bluesky', handle: account.handle },
      });

      return c.json({ account });
    } catch (error) {
      if (error instanceof BlueskyAccountError) {
        throw ApiError.badRequest(
          'Bluesky refused those credentials. An app password is not the account password.',
          { appPassword: [error.message] },
        );
      }
      throw error;
    }
  });

  /** The workspace's X account, and a sign-in in progress if there is one. */
  api.get('/integrations/x', async (c) => {
    const actor = c.get('actor');
    return c.json({
      canConnect: Boolean(options.xOAuth && options.encryptionKey),
      account: await xAccountSummary(c.get('db'), actor.workspaceId),
    });
  });

  /**
   * Starts connecting an X account: returns the URL to open. `og connect x`
   * opens it and polls `GET /integrations/x` until the callback lands.
   */
  api.post('/integrations/x/oauth/start', async (c) => {
    const actor = c.get('actor');
    if (!canApprove(actor)) throw ApiError.forbidden('connecting an X account');
    if (!options.xOAuth || !options.encryptionKey) {
      throw new ApiError(503, 'x_unconfigured', 'This deployment has no X app (X_CLIENT_ID).');
    }
    const started = await startXConnect(c.get('db'), {
      workspaceId: actor.workspaceId,
      oauth: options.xOAuth,
      encryptionKey: options.encryptionKey,
    });
    return c.json({ authorizeUrl: started.authorizeUrl, expiresAt: started.expiresAt });
  });

  /**
   * Connects X through the member's own browser session (`auth_token` +
   * `ct0` cookies): the free route, since X's API is paid-only for new
   * developers. Against X's terms, so `acknowledgeTerms` must be true and the
   * choice is audited against the person who made it.
   */
  api.put('/integrations/x/session', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('connecting an X session');
    if (!options.encryptionKey) {
      throw new ApiError(503, 'no_key', 'This deployment has no SECRET_ENCRYPTION_KEY.');
    }
    const body = await parseBody(
      c.req.raw,
      z.object({
        authToken: z.string().min(20),
        ct0: z.string().min(20),
        acknowledgeTerms: z.literal(true),
      }),
    );
    try {
      const account = await connectXSession(db, {
        workspaceId: actor.workspaceId,
        authToken: body.authToken,
        ct0: body.ct0,
        encryptionKey: options.encryptionKey,
      });
      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'integration.connected',
        entityKind: 'workspace',
        entityId: actor.workspaceId,
        detail: { network: 'x', sessionAutomation: true, acknowledgedTerms: true },
      });
      return c.json({ account });
    } catch (error) {
      if (error instanceof XAccountError) throw ApiError.badRequest(error.message);
      throw error;
    }
  });

  api.delete('/integrations/x', async (c) => {
    const actor = c.get('actor');
    if (!canApprove(actor)) throw ApiError.forbidden('disconnecting an X account');
    return c.json({ disconnected: await disconnectXAccount(c.get('db'), actor.workspaceId) });
  });

  /** The workspace's LinkedIn session, if one is connected. */
  api.get('/integrations/linkedin', async (c) => {
    const actor = c.get('actor');
    return c.json({
      canConnect: Boolean(options.encryptionKey),
      account: await linkedInAccountSummary(c.get('db'), actor.workspaceId),
    });
  });

  /**
   * Connects a LinkedIn session from the member's `li_at` cookie.
   *
   * There is no OAuth route to commenting on someone else's post, so this is
   * the one connect that takes a pasted credential. `acknowledgeTerms` must be
   * true: automating LinkedIn is against its terms and risks the account, and
   * that choice is recorded against the person who made it.
   */
  api.put('/integrations/linkedin', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    if (!canApprove(actor)) throw ApiError.forbidden('connecting a LinkedIn session');
    if (!options.encryptionKey) {
      throw new ApiError(503, 'no_key', 'This deployment has no SECRET_ENCRYPTION_KEY.');
    }
    const body = await parseBody(
      c.req.raw,
      z.object({ liAt: z.string().min(20), acknowledgeTerms: z.literal(true) }),
    );
    try {
      const account = await connectLinkedInSession(db, {
        workspaceId: actor.workspaceId,
        liAt: body.liAt,
        encryptionKey: options.encryptionKey,
      });
      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'integration.connected',
        entityKind: 'workspace',
        entityId: actor.workspaceId,
        detail: { network: 'linkedin', sessionAutomation: true, acknowledgedTerms: true },
      });
      return c.json({ account });
    } catch (error) {
      if (error instanceof LinkedInAccountError) {
        throw ApiError.badRequest(`LinkedIn refused that cookie: ${error.message}`);
      }
      throw error;
    }
  });

  api.delete('/integrations/linkedin', async (c) => {
    const actor = c.get('actor');
    if (!canApprove(actor)) throw ApiError.forbidden('disconnecting a LinkedIn session');
    return c.json({
      disconnected: await disconnectLinkedInSession(c.get('db'), actor.workspaceId),
    });
  });

  api.delete('/integrations/bluesky', async (c) => {
    const actor = c.get('actor');
    if (!canApprove(actor)) throw ApiError.forbidden('disconnecting a Bluesky account');

    const removed = await disconnectBlueskyAccount(c.get('db'), actor.workspaceId);
    return c.json({ disconnected: removed });
  });

  api.put('/integrations/email', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('connecting a sending mailbox');
    await requireVerifiedEmail(db, actor);

    const body = await parseBody(c.req.raw, connectEmailAccountSchema);

    try {
      const account = await connectEmailAccount(db, {
        workspaceId: actor.workspaceId,
        account: {
          host: body.host,
          port: body.port,
          secure: body.secure,
          username: body.username,
          password: body.password,
          fromEmail: body.fromEmail,
          ...(body.fromName ? { fromName: body.fromName } : {}),
          ...(body.replyTo ? { replyTo: body.replyTo } : {}),
          ...(body.imapHost
            ? {
                imapHost: body.imapHost,
                imapPort: body.imapPort ?? 993,
                imapSecure: body.imapSecure ?? true,
              }
            : {}),
        },
        encryptionKey: options.encryptionKey,
        verify: body.skipVerification !== true,
      });

      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'integration.connected',
        entityKind: 'workspace',
        entityId: actor.workspaceId,
        // The host and address are recorded; the password is not, here or
        // anywhere else that is readable.
        detail: { network: 'email', host: body.host, fromEmail: body.fromEmail },
      });

      return c.json({ connected: true, account });
    } catch (error) {
      if (error instanceof EmailAccountError) {
        // The mail server's own words. "535 Username and Password not
        // accepted" is actionable; "could not connect" is not.
        throw new ApiError(error.code === 'not_configured' ? 503 : 400, error.code, error.message);
      }
      throw error;
    }
  });

  api.delete('/integrations/email', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('disconnecting a sending mailbox');

    const removed = await disconnectEmailAccount(db, actor.workspaceId);

    if (removed) {
      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'integration.disconnected',
        entityKind: 'workspace',
        entityId: actor.workspaceId,
        detail: { network: 'email' },
      });
    }

    return c.json({ disconnected: removed });
  });

  // ---------------------------------------------------------------- status
  //
  // What the workflow is doing right now, and the running commentary behind it.
  api.get('/status', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const campaignId = c.req.query('campaignId');

    const [status, events] = await Promise.all([
      workflowStatus(db, actor.workspaceId),
      readEvents(db, {
        workspaceId: actor.workspaceId,
        ...(campaignId ? { campaignId } : {}),
        limit: clampLimit(c.req.query('limit')),
      }),
    ]);

    return c.json({ status, events });
  });

  /**
   * The live feed, as Server-Sent Events.
   *
   * SSE rather than a WebSocket because the traffic is one-way and this process
   * already proxies HTTP for the PWA — a socket upgrade through that proxy is a
   * second transport to get right for no gain. Reconnection is the browser's
   * job and it resumes from `Last-Event-ID`, which is the `seq` cursor, so a
   * dropped connection replays exactly what was missed and nothing else.
   *
   * The loop polls rather than subscribing to an in-process bus: the writes
   * come from the worker loop, the API and (in future) any other process, and
   * a cursor over a table is the only thing that sees all three.
   */
  api.get('/events', (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const campaignId = c.req.query('campaignId');

    // `Last-Event-ID` is sent by the browser on reconnect; the query parameter
    // is for a first connection that already rendered a page of history.
    const resumeFrom = Number(c.req.header('last-event-id') ?? c.req.query('since') ?? 0);

    let cursor = Number.isFinite(resumeFrom) && resumeFrom > 0 ? resumeFrom : 0;
    let closed = false;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const encoder = new TextEncoder();

        const send = (event: string, data: unknown, id?: number): void => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(
                `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\n` +
                  `data: ${JSON.stringify(data)}\n\n`,
              ),
            );
          } catch {
            closed = true;
          }
        };

        // Tell the client how long to wait before reconnecting, then send the
        // current picture immediately so the UI is never blank while waiting
        // for something to happen.
        controller.enqueue(encoder.encode('retry: 3000\n\n'));

        try {
          const initial = await workflowStatus(db, actor.workspaceId);
          if (cursor === 0) cursor = initial.latestSeq;
          send('status', initial);
        } catch {
          // A failed first snapshot must not close the stream; the poll below
          // will produce one shortly.
        }

        let ticks = 0;

        while (!closed) {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          if (closed) break;

          try {
            const events = await readEvents(db, {
              workspaceId: actor.workspaceId,
              ...(campaignId ? { campaignId } : {}),
              sinceSeq: cursor,
              limit: 100,
            });

            for (const event of events) {
              cursor = Math.max(cursor, event.seq);
              send('workflow', event, event.seq);
            }

            // The status block is a set of aggregates, so it is refreshed on a
            // slower beat than the event tail — every fifth tick — rather than
            // running six aggregate queries every two seconds per open tab.
            ticks += 1;
            if (events.length > 0 || ticks % 5 === 0) {
              send('status', await workflowStatus(db, actor.workspaceId));
            } else {
              // A comment frame. Keeps proxies and load balancers from closing
              // an idle connection, and costs one line.
              controller.enqueue(encoder.encode(': keepalive\n\n'));
            }
          } catch {
            closed = true;
          }
        }

        try {
          controller.close();
        } catch {
          // Already closed by the client going away.
        }
      },
      cancel() {
        closed = true;
      },
    });

    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        // The PWA is served through this same process's proxy, and a buffering
        // intermediary turns a live feed into a batch delivered at the end.
        'x-accel-buffering': 'no',
      },
    });
  });

  // ----------------------------------------------------------------- social
  //
  // Prefilled composers for the networks the capability matrix marks
  // manual-only. Nothing here posts on anyone's behalf.
  api.get('/recommendations/:id/share', async (c) => {
    const actor = c.get('actor');

    try {
      const view = await shareLinksFor(c.get('db'), actor.workspaceId, c.req.param('id'), {
        ...(c.req.query('mastodonInstance')
          ? { mastodonInstance: c.req.query('mastodonInstance') as string }
          : {}),
        ...(c.req.query('subreddit') ? { subreddit: c.req.query('subreddit') as string } : {}),
        ...(c.req.query('url') ? { url: c.req.query('url') as string } : {}),
      });

      return c.json(view);
    } catch (error) {
      if (error instanceof SocialError) throw ApiError.badRequest(error.message);
      throw error;
    }
  });

  /**
   * Records that a composer was opened.
   *
   * The client calls this as it opens the window rather than after, because
   * the window is the network's own site and nothing comes back from it.
   */
  api.post('/recommendations/:id/share', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    if (!canApprove(actor)) throw ApiError.forbidden('posting on a network');

    const body = safeJson(await c.req.raw.text());
    const network = String(body.network ?? '') as ShareNetwork;

    if (!(network in SHARE_TARGETS)) throw ApiError.badRequest('unknown network');

    try {
      const view = await shareLinksFor(db, actor.workspaceId, c.req.param('id'), {
        ...(typeof body.text === 'string' ? { text: body.text } : {}),
        ...(typeof body.url === 'string' ? { url: body.url } : {}),
        ...(typeof body.mastodonInstance === 'string'
          ? { mastodonInstance: body.mastodonInstance }
          : {}),
        ...(typeof body.subreddit === 'string' ? { subreddit: body.subreddit } : {}),
      });

      const link = view.links.find((candidate) => candidate.network === network);
      if (!link) throw new SocialError(`${network} cannot be posted to for this lead`);

      const recorded = await recordShare(db, actor.workspaceId, {
        recommendationId: c.req.param('id'),
        network,
        shareUrl: link.url,
        text: link.text || view.text,
        ...(typeof body.url === 'string' ? { url: body.url } : {}),
      });

      return c.json({ ...recorded, link }, 201);
    } catch (error) {
      if (error instanceof SocialError) throw ApiError.badRequest(error.message);
      throw error;
    }
  });

  api.post('/social-posts/:id/confirm', async (c) => {
    const actor = c.get('actor');
    const confirmed = await confirmShare(c.get('db'), actor.workspaceId, c.req.param('id'));
    if (!confirmed) throw ApiError.notFound('post');
    return c.json({ confirmed: true });
  });

  // --------------------------------------------------------------- signals
  api.get('/signals', async (c) => {
    const actor = c.get('actor');
    const limit = clampLimit(c.req.query('limit'));
    const signals = await repo.listSignals(
      c.get('db'),
      actor.workspaceId,
      limit,
      repo.parseSignalCursor(c.req.query('before')),
    );
    // A full page may have more behind it; a short one is the end.
    const next =
      signals.length >= limit ? repo.signalCursorOf(signals[signals.length - 1] as never) : null;
    return c.json({ signals, next_cursor: next });
  });

  // ---------------------------------------------------------- suppressions
  api.post('/suppressions', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const body = await parseBody(c.req.raw, createSuppressionSchema);

    const id = newId('suppression');
    await db.batch([
      {
        sql: `INSERT INTO suppression_entries (id, reason, scope, workspace_id, source, created_at)
              VALUES (?, ?, ?, ?, 'user', ?)`,
        args: [id, body.reason, body.scope, actor.workspaceId, now()],
      },
      ...body.matchKeys.map((key) => ({
        sql: `INSERT INTO suppression_keys (match_key, suppression_id, scope, workspace_id)
              VALUES (?, ?, ?, ?)`,
        args: [key, id, body.scope, body.scope === 'global' ? null : actor.workspaceId],
      })),
    ]);

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'suppression.created',
      entityKind: 'suppression',
      entityId: id,
      detail: { reason: body.reason, scope: body.scope, keys: body.matchKeys.length },
    });

    // Announced per person. A key that is an address or a domain names nobody
    // in particular yet, and inventing a person for it would be a guess.
    for (const key of body.matchKeys) {
      if (!key.startsWith('person:')) continue;
      await emitWebhookEvent(db, actor.workspaceId, 'person.suppressed', {
        personId: key.slice('person:'.length),
        reason: body.reason,
        source: 'user',
        suppressionId: id,
      });
    }

    return c.json({ suppressionId: id }, 201);
  });

  // ---------------------------------------------------------------- privacy
  api.post('/privacy/requests', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');
    const body = await parseBody(c.req.raw, privacyRequestSchema);

    const id = newId('privacyRequest');
    const stamp = now();
    // 45 days is the DROP processing cadence referenced in PRD §17.2.
    const dueAt = new Date(Date.now() + 45 * 86_400_000).toISOString();

    await db.execute({
      sql: `INSERT INTO privacy_requests (id, kind, status, source_channel, subject_match_keys,
            received_at, due_at, note) VALUES (?, ?, 'received', ?, ?, ?, ?, ?)`,
      args: [
        id,
        body.kind,
        body.sourceChannel,
        JSON.stringify(body.subjectMatchKeys),
        stamp,
        dueAt,
        body.note ?? null,
      ],
    });

    await db.execute({
      sql: `INSERT INTO deletion_jobs (id, privacy_request_id, status, created_at)
            VALUES (?, ?, 'pending', ?)`,
      args: [newId('deletionJob'), id, stamp],
    });

    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'privacy_request.received',
      entityKind: 'privacy_request',
      entityId: id,
      detail: { kind: body.kind, channel: body.sourceChannel },
    });

    return c.json({ privacyRequestId: id, status: 'received', dueAt }, 201);
  });

  // ------------------------------------------------------------------ usage
  api.get('/usage', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    // The plan and what is left of it, not only a pile of raw events. "How
    // much have I used" is the question; a per-unit sum is the arithmetic
    // behind it and answers nobody on its own.
    const [status, rows] = await Promise.all([
      budgetStatus(db, actor.workspaceId),
      db.execute({
        sql: `SELECT unit, sum(quantity) AS quantity, sum(cost_usd) AS cost_usd
                FROM usage_events WHERE workspace_id = ? GROUP BY unit`,
        args: [actor.workspaceId],
      }),
    ]);

    return c.json({
      plan: {
        id: status.plan.id,
        name: status.plan.name,
        prospectsPerMonth: status.plan.prospectsPerMonth,
        gridCellsPerMonth: status.plan.gridCellsPerMonth,
      },
      thisMonth: {
        prospectsContacted: status.usage.prospectsContacted,
        prospectsRemaining: Math.max(
          0,
          status.plan.prospectsPerMonth - status.usage.prospectsContacted,
        ),
        gridCells: status.usage.gridCells,
        gridCellsRemaining: Math.max(0, status.plan.gridCellsPerMonth - status.usage.gridCells),
        exhausted: status.exhausted,
      },
      credits: status.credits,
      onCredits: status.onCredits,
      usage: rows.rows,
    });
  });

  // ------------------------------------------------------- codes + invites
  //
  // A credit code grants prospect credits into `credit_ledger`; invites and
  // ?ref= links come from @profullstack/affiliates. See credit-codes.ts.

  const requireCodes = (): CodeServices => {
    if (!options.codes) {
      throw new ApiError(503, 'codes_unconfigured', 'Codes are not available here.');
    }
    return options.codes;
  };

  /** A person, not the service token: codes and invites belong to someone. */
  const requirePerson = (actor: RequestActor): void => {
    if (actor.credential === 'service' || actor.userId === 'usr_service') {
      throw ApiError.forbidden('codes and invites need a signed-in person or their API key');
    }
  };

  /**
   * The public origin for links someone will share: the configured app URL,
   * unless it still says localhost, in which case the request's own host.
   */
  const shareOrigin = (request: Request): string => {
    if (options.appUrl && !/localhost|127\.0\.0\.1/.test(options.appUrl)) {
      return options.appUrl.replace(/\/$/, '');
    }
    const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    const proto =
      request.headers.get('x-forwarded-proto') ?? new URL(request.url).protocol.replace(':', '');
    return host ? `${proto}://${host}` : new URL(request.url).origin;
  };

  api.post('/credits/redeem', async (c) => {
    const actor = c.get('actor');
    requirePerson(actor);
    const codes = requireCodes();
    const body = safeJson(await c.req.raw.text());
    const code = cleanCode(body.code);
    if (!code) throw ApiError.badRequest('enter a code');

    const outcome = await redeemCreditCode(c.get('db'), codes, {
      userId: actor.userId,
      organizationId: actor.organizationId,
      code,
    });
    if (!outcome.ok) {
      throw new ApiError(outcome.reason === 'invalid' ? 404 : 409, outcome.reason, outcome.message);
    }

    await repo.audit(c.get('db'), {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'billing.code_redeemed',
      entityKind: 'organization',
      entityId: actor.organizationId,
      detail: { prospects: outcome.prospects },
    });
    return c.json(outcome);
  });

  api.get('/invites', async (c) => {
    const actor = c.get('actor');
    requirePerson(actor);
    return c.json(await inviteSummary(requireCodes(), actor.userId, shareOrigin(c.req.raw)));
  });

  api.post('/invites', async (c) => {
    const actor = c.get('actor');
    requirePerson(actor);
    const body = safeJson(await c.req.raw.text());
    const note = typeof body.note === 'string' ? body.note : '';
    const outcome = await createInvite(requireCodes(), actor.userId, note, shareOrigin(c.req.raw));
    if (!outcome.ok) {
      throw new ApiError(409, 'no_invites_left', 'You have used all your invites.');
    }
    return c.json(outcome, 201);
  });

  /**
   * Minting is for the operator only: the service token (API_TOKEN), never a
   * session or a workspace key, since no customer role may print credit.
   */
  api.post('/admin/credit-codes', async (c) => {
    const actor = c.get('actor');
    if (actor.credential !== 'service') throw ApiError.forbidden('minting needs the service token');
    const body = safeJson(await c.req.raw.text());
    try {
      const minted = await mintCreditCode(requireCodes(), {
        prospects: Number(body.prospects),
        label: typeof body.label === 'string' ? body.label : '',
        ...(body.max === undefined ? {} : { maxRedemptions: Number(body.max) }),
        ...(body.expiresInDays === undefined || body.expiresInDays === null
          ? {}
          : { expiresInDays: Number(body.expiresInDays) }),
        createdBy: 'service',
      });
      return c.json(minted, 201);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw ApiError.badRequest(error instanceof Error ? error.message : String(error));
    }
  });

  api.get('/admin/credit-codes', async (c) => {
    const actor = c.get('actor');
    if (actor.credential !== 'service') throw ApiError.forbidden('listing needs the service token');
    return c.json({ codes: await requireCodes().credits.list() });
  });

  api.post('/admin/credit-codes/:id/revoke', async (c) => {
    const actor = c.get('actor');
    if (actor.credential !== 'service')
      throw ApiError.forbidden('revoking needs the service token');
    try {
      await requireCodes().credits.revoke(c.req.param('id'));
    } catch {
      throw ApiError.notFound('code');
    }
    return c.json({ revoked: true });
  });

  // ---------------------------------------------------------------- billing
  api.get('/billing/team-inbox', async (c) => {
    return c.json(
      await teamInboxBilling(
        c.get('db'),
        c.get('actor'),
        options.coinpay !== undefined,
        c.req.query('purchase'),
      ),
    );
  });

  api.post('/billing/team-inbox/checkout', async (c) => {
    if (!options.coinpay) {
      throw new ApiError(503, 'payments_unconfigured', 'This deployment cannot take payments.');
    }
    return c.json(
      await startTeamInboxCheckout(
        c.get('db'),
        options.coinpay,
        c.get('actor'),
        (options.appUrl ?? 'https://outreachgraph.com').replace(/\/$/, ''),
      ),
      201,
    );
  });

  api.get('/billing', async (c) => {
    const actor = c.get('actor');
    const db = c.get('db');

    const [status, overview, plans] = await Promise.all([
      budgetStatus(db, actor.workspaceId),
      billingOverview(db, { organizationId: actor.organizationId }),
      planBillingOverview(db, {
        organizationId: actor.organizationId,
        workspaceId: actor.workspaceId,
      }),
    ]);

    return c.json({
      plan: {
        id: status.plan.id,
        name: status.plan.name,
        prospectsPerMonth: status.plan.prospectsPerMonth,
        // When the paid term in force ends. Null on Free and on a plan with no end date.
        paidUntil: plans.paidUntil,
      },
      usage: status.usage,
      credits: overview.credits,
      onCredits: status.onCredits,
      exhausted: status.exhausted,
      packs: overview.packs,
      purchases: overview.purchases,
      // The UI cannot offer a chain the deployment has no credentials for, and
      // an empty list is a clearer "not for sale here" than a button that 503s.
      canPurchase: options.coinpay !== undefined,
      // Plan terms: what is on sale, what a payment would do to this account,
      // and the payments already opened. The same people who may buy credits
      // may buy a plan, on the same rail.
      planOffers: plans.offers,
      planPurchases: plans.purchases,
      canBuyPlan:
        options.coinpay !== undefined && (actor.role === 'owner' || actor.role === 'admin'),
    });
  });

  /**
   * Starts a purchase and hands back the hosted checkout URL: a credit pack
   * (`packId`) or one prepaid plan term (`planId`), never both.
   *
   * Owners and admins only. Buying credits spends the organization's money,
   * which is a narrower permission than approving outreach — `canApprove`
   * deliberately includes `member`, and a member should not be able to commit
   * their employer to a payment. A plan is the same money, so it is the same
   * gate.
   */
  api.post('/billing/checkout', async (c) => {
    const actor = c.get('actor');

    if (actor.role !== 'owner' && actor.role !== 'admin') {
      throw ApiError.forbidden('Only an owner or admin can buy credits.');
    }

    if (!options.coinpay) {
      throw new ApiError(503, 'payments_unconfigured', 'This deployment cannot take payments.');
    }

    const body = await parseBody(
      c.req.raw,
      z
        .object({
          packId: z.string().min(1).optional(),
          planId: z.string().min(1).optional(),
          // Older clients still send a chain; the buyer now picks on CoinPay's page.
          blockchain: z.string().optional(),
        })
        .refine((value) => (value.packId === undefined) !== (value.planId === undefined), {
          message: 'Send packId or planId, not both.',
        }),
    );

    if (body.planId !== undefined) {
      const result = await startPlanPurchase(c.get('db'), options.coinpay, {
        organizationId: actor.organizationId,
        workspaceId: actor.workspaceId,
        userId: actor.userId,
        planId: body.planId,
        appUrl: options.appUrl ?? 'https://outreachgraph.com',
      });

      await repo.audit(options.db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'billing.checkout_started',
        entityKind: 'plan_purchase',
        entityId: result.purchaseId,
        detail: { planId: result.plan.id, termDays: result.termDays },
      });

      return c.json(
        {
          purchaseId: result.purchaseId,
          paymentUrl: result.paymentUrl,
          plan: { id: result.plan.id, name: result.plan.name, priceUsd: result.plan.priceUsd },
          termDays: result.termDays,
        },
        201,
      );
    }

    const packId = body.packId ?? '';

    try {
      const result = await startCreditPurchase(c.get('db'), options.coinpay, {
        organizationId: actor.organizationId,
        workspaceId: actor.workspaceId,
        userId: actor.userId,
        packId,
        appUrl: options.appUrl ?? 'https://outreachgraph.com',
        ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
      });

      await auditCheckoutStarted(actor, result);

      return c.json(
        {
          purchaseId: result.purchaseId,
          paymentUrl: result.paymentUrl,
          pack: result.pack,
        },
        201,
      );
    } catch (error) {
      if (error instanceof BillingError) {
        throw new ApiError(error.status, 'checkout_failed', error.message);
      }

      throw error;
    }
  });

  /** What the /checkout page renders: the packs, the selection from the link, the balance. */
  api.get('/billing/checkout/view', async (c) => {
    const view = await creditCheckoutView(
      creditCheckout,
      { db: c.get('db'), coinpay: options.coinpay },
      c.get('actor'),
      c.req.query(),
    );
    return c.json({ view });
  });

  app.route(`/api/v1`, api);

  // Single error shape for every failure (PRD §24).
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      const retryAfter = (error.details as { retryAfterSeconds?: unknown } | undefined)
        ?.retryAfterSeconds;
      if (error.status === 429 && typeof retryAfter === 'number') {
        c.header('retry-after', String(retryAfter));
      }
      return c.json(
        {
          error: {
            code: error.code,
            message: error.message,
            ...(error.details === undefined ? {} : { details: error.details }),
          },
        },
        error.status as 400,
      );
    }

    // Seal v2: a credential that needs the workspace's unlock (or a passphrase
    // that was never set) is a 409 with the way out, not a 500.
    if (error instanceof SecretsLockedError) {
      return c.json({ error: { code: 'keys_locked', message: error.message } }, 409);
    }

    console.error('unhandled error', error);
    return c.json({ error: { code: 'internal_error', message: 'internal error' } }, 500);
  });

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'route not found' } }, 404));

  return app;
}

/** What approving one card did, or why it could not be done. */
export type ApproveOutcome =
  | {
      readonly ok: false;
      /** Which gate refused. Absent when the engine declined without naming one. */
      readonly gate: string | undefined;
      readonly reason: string;
      readonly decision: string;
      readonly policyVersion: string;
    }
  | {
      readonly ok: true;
      readonly approvalId: string;
      readonly actionId: string;
      readonly decision: string;
      readonly policyVersion: string;
      readonly delivery?: { sent: boolean; to?: string; reason?: string; deferredUntil?: string };
      readonly scheduled?: { queued: boolean; runAt: string };
      readonly research?: { queued: boolean; url?: string; reason?: string };
      /** Present when the approval produced a hand-off card for a human to act on. */
      readonly handoff?: Handoff;
    };

/**
 * Approving one recommendation: the policy recheck, the rows, the send.
 *
 * Extracted so that approving one card and approving two hundred are the same
 * code rather than two implementations that agree until they don't. A bulk
 * path that reimplemented this would be a second place to forget the policy
 * recheck, the audit row, or the fact that approving an email is the
 * instruction to send it — and the divergence would be invisible, because the
 * bulk path is the one nobody watches.
 *
 * A refusal is returned rather than thrown. Callers approving one card turn it
 * into a 409; callers approving many need to keep going and count it.
 */
async function approveRecommendation(
  db: Client,
  options: AppOptions,
  actor: RequestActor,
  recommendation: repo.RecommendationRow,
  input: {
    readonly editedBody?: string | undefined;
    readonly note?: string | undefined;
    /**
     * Write a draft for a hand-off that has none. One model call per card, so
     * the single-card route asks for it and the bulk route does not: two
     * hundred inline drafts would be a two-hundred-call invoice behind one
     * button, and the card works without one (the text is picked up from the
     * drafts table whenever one is written later).
     */
    readonly draftIfMissing?: boolean;
    /**
     * Accept a hand-off as an outcome. The reviewer's routes do; the AutoGTM
     * reply route does not, because an agent asking to send a reply needs a
     * send or a refusal it can act on, not a card waiting for a human.
     */
    readonly allowHandoff?: boolean;
  },
): Promise<ApproveOutcome> {
  let decision: PolicyResult & { readonly pacedUntil?: string } =
    input.allowHandoff === true
      ? await handoffAwareDecision(db, actor, recommendation, options.mailer !== undefined)
      : await recheckPolicy(db, actor, recommendation, options.mailer !== undefined);

  // Approving is never limited (owner's call, 2026-10-26: "approvals should be
  // unlimited"). When the only thing in the way is pacing — today's cap, a
  // cooldown, a weekly limit — the card is approved now and the send waits
  // for `holdUntil`. Everything else (suppression, screening, confidence, an
  // open conversation) still refuses, exactly as before.
  let holdUntil: string | undefined;
  const acceptable = (d: PolicyResult): boolean =>
    isExecutable(d.decision, true) || (input.allowHandoff === true && isHandoffDecision(d));
  if (!acceptable(decision) && onlyPacing(decision)) {
    const unpaced = await recheckPolicy(
      db,
      actor,
      recommendation,
      options.mailer !== undefined,
      undefined,
      false,
      true,
    );
    if (acceptable(unpaced)) {
      holdUntil = decision.pacedUntil;
      decision = unpaced;
    }
  }

  // `manual_only` from the capability matrix or a missing account is not a
  // refusal: it is permitted work a person has to do by hand. Production held
  // 200 cards this way (175 LinkedIn engagement, 25 X replies with no account
  // connected) and approving any of them was a 409, so none ever reached the
  // human who could have done them. They are approved as hand-offs instead.
  // Anything else short of executable, `deny` above all, is still refused.
  const handoff = input.allowHandoff === true && isHandoffDecision(decision);

  if (!isExecutable(decision.decision, true) && !handoff) {
    await repo.audit(db, {
      workspaceId: actor.workspaceId,
      actorKind: 'user',
      actorId: actor.userId,
      eventType: 'recommendation.approval_blocked',
      entityKind: 'recommendation',
      entityId: recommendation.id,
      detail: { decision: decision.decision, gate: decision.gate, reason: decision.reason },
    });

    return {
      ok: false,
      gate: decision.gate,
      reason: decision.reason,
      decision: decision.decision,
      policyVersion: decision.policyVersion,
    };
  }

  // An email that would be sent now needs words and an address. Approving
  // one without either recorded an action that could only fail, and the card
  // left the queue looking handled: 37 of them in the Engineering Contracts
  // campaign (2026-10-26). It stays pending instead, where autopilot drafts it
  // and `find_email` looks for an address, and the reason says which is missing.
  if (
    !handoff &&
    recommendation.network === 'email' &&
    recommendation.action === 'send_email' &&
    recommendation.expected_goal !== 'continue_conversation'
  ) {
    const ready = await emailCardReadiness(db, actor.workspaceId, recommendation.id);
    const missing = !ready.recipient
      ? 'no address published for this person or their company'
      : ready.refused
        ? ready.refused
        : !ready.hasDraft && !input.editedBody?.trim()
          ? 'no drafted message yet'
          : undefined;
    if (missing) {
      await repo.audit(db, {
        workspaceId: actor.workspaceId,
        actorKind: 'user',
        actorId: actor.userId,
        eventType: 'recommendation.approval_blocked',
        entityKind: 'recommendation',
        entityId: recommendation.id,
        detail: { gate: 'not_sendable', reason: missing },
      });
      return {
        ok: false,
        gate: 'not_sendable',
        reason: missing,
        decision: decision.decision,
        policyVersion: decision.policyVersion,
      };
    }
  }

  let draft = await db.execute({
    sql: 'SELECT body FROM drafts WHERE recommendation_id = ? LIMIT 1',
    args: [recommendation.id],
  });

  // A hand-off's whole value is the text to paste, so one without a draft
  // gets one written here when the caller will pay for it. A refusal or an
  // error leaves an empty textarea rather than blocking the approval: the
  // person can still open the post and write two lines themselves.
  if (
    handoff &&
    input.draftIfMissing &&
    !input.editedBody &&
    draft.rows.length === 0 &&
    options.model &&
    isOutboundAction(recommendation.action as ActionKind)
  ) {
    try {
      const drafted = await draftForRecommendation(db, options.model, recommendation.id);
      if (drafted.ok) {
        draft = await db.execute({
          sql: 'SELECT body FROM drafts WHERE recommendation_id = ? LIMIT 1',
          args: [recommendation.id],
        });
      }
    } catch (error) {
      console.warn('hand-off draft failed', recommendation.id, error);
    }
  }

  const finalBody = input.editedBody ?? (draft.rows[0]?.body as string | undefined) ?? undefined;

  const approvalId = newId('approval');
  const stamp = now();

  await db.batch([
    {
      sql: `INSERT INTO approvals (id, workspace_id, recommendation_id, decision, decided_by,
            decided_at, note, edited_body)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        approvalId,
        actor.workspaceId,
        recommendation.id,
        input.editedBody ? 'edit_and_approve' : 'approve',
        actor.userId,
        stamp,
        input.note ?? null,
        input.editedBody ?? null,
      ],
    },
    {
      sql: `UPDATE recommendations SET status = 'approved' WHERE id = ?`,
      args: [recommendation.id],
    },
  ]);

  // Manual-only actions are recorded for the user to carry out themselves.
  const mode =
    decision.decision === 'manual_only'
      ? 'manual'
      : modeForNetwork(recommendation.network as Network);

  const actionId = await repo.recordAction(db, {
    workspaceId: actor.workspaceId,
    recommendationId: recommendation.id,
    personId: recommendation.person_id,
    kind: recommendation.action as ActionKind,
    network: recommendation.network as Network,
    mode,
    ...(finalBody ? { body: finalBody } : {}),
  });

  await repo.audit(db, {
    workspaceId: actor.workspaceId,
    actorKind: 'user',
    actorId: actor.userId,
    eventType: 'recommendation.approved',
    entityKind: 'recommendation',
    entityId: recommendation.id,
    detail: {
      actionId,
      decision: decision.decision,
      edited: Boolean(input.editedBody),
      ...(handoff ? { handoff: true, gate: decision.gate } : {}),
    },
  });

  await emitWebhookEvent(db, actor.workspaceId, 'recommendation.approved', {
    recommendationId: recommendation.id,
    actionId,
    personId: recommendation.person_id,
    campaignId: recommendation.campaign_id,
    action: recommendation.action,
    network: recommendation.network,
    mode,
    handoff,
    // Research and other internal cards are approvals too, but they start no
    // conversation; a CRM uses this to ignore them.
    outbound: isOutboundAction(recommendation.action as ActionKind),
    approvedBy: actor.userId,
  });

  // Approving an email is the instruction to send it.
  //
  // Splitting approval from delivery is what left the product telling people
  // to go and paste the message into their own mail client. There is nothing
  // for a reviewer to do between the two steps: they have already read the
  // evidence, read the words and said yes. So the send happens here, inline,
  // and its outcome is part of the same answer — a failure the reviewer can
  // see beats an approved action sitting in a queue nobody is watching.
  const delivery =
    mode === 'customer_managed' && recommendation.network === 'email'
      ? holdUntil
        ? await holdEmailAction(db, actor, actionId, decision.policyVersion, holdUntil)
        : await sendEmailAction(db, options, actor, actionId, decision.policyVersion)
      : undefined;

  // Approving an X or LinkedIn card is the same instruction, carried out at a
  // human pace: scheduled behind the workspace's other approved posts rather
  // than sent inline, so "approve all" is not a hundred posts in one second.
  const scheduled =
    mode !== 'manual' && isPacedNetwork(recommendation.network)
      ? await scheduleSocialDelivery(db, {
          workspaceId: actor.workspaceId,
          actionId,
          network: recommendation.network,
          // Counted against its own cap: invitations, visits and follows each
          // have a LinkedIn budget of their own.
          kind: recommendation.action,
          actor: { actorKind: 'user', actorId: actor.userId },
          policyVersion: decision.policyVersion,
          ...(holdUntil ? { notBeforeMs: Date.parse(holdUntil) } : {}),
        })
      : undefined;

  // Approving research is the instruction to go and research.
  //
  // `refresh_research` had no executor anywhere — the job runner knows four
  // kinds and this was not one of them — so approving one of these cards wrote
  // three rows and then stopped. Nothing re-read the site, so the card that
  // existed *because* we had nothing to say produced nothing to say, and the
  // next tick proposed the same card again. Production held 73 of them.
  let research: { queued: boolean; url?: string; reason?: string } | undefined;

  if (recommendation.action === 'refresh_research') {
    const site = await queryOne<{ domain: string }>(
      db,
      `SELECT co.domain
         FROM people p
         JOIN companies co ON co.id = p.current_company_id
        WHERE p.id = ? AND co.domain IS NOT NULL AND trim(co.domain) <> ''`,
      [recommendation.person_id],
    );

    // No domain is a real answer, not a failure: a person with no company on
    // file has no site to re-read, and saying so beats a job that cannot run.
    if (site?.domain) {
      const target = normaliseUrl(site.domain);
      const queued = await enqueue(db, {
        workspaceId: actor.workspaceId,
        kind: 'crawl_site',
        payload: {
          url: target,
          ...(recommendation.campaign_id ? { campaignId: recommendation.campaign_id } : {}),
        },
        // The same key `POST /prospects/by-url` uses, so approving research
        // for twenty people at one company reads that company's site once.
        // Without it a page naming fifty-seven people asks for that page
        // fifty-seven times, and every read finds the same fifty-seven.
        dedupeKey: crawlDedupeKey(target),
      });
      research = { queued: queued.queued, url: target };
    } else {
      research = { queued: false, reason: 'no company domain on file' };
    }

    // The approval is the whole of the work: nothing else ever picks a queued
    // research action up, so leaving it 'queued' made it read as a stuck queue.
    await db.execute({
      sql: `UPDATE actions SET status = 'completed', executed_at = ? WHERE id = ? AND status = 'queued'`,
      args: [new Date().toISOString(), actionId],
    });
  }

  return {
    ok: true,
    approvalId,
    actionId,
    decision: decision.decision,
    policyVersion: decision.policyVersion,
    ...(delivery ? { delivery } : {}),
    ...(scheduled ? { scheduled } : {}),
    ...(research ? { research } : {}),
    ...(handoff ? { handoff: await handoffFor(db, actor.workspaceId, actionId) } : {}),
  };
}

/** The card for an action just written, read back through the same query the list uses. */
async function handoffFor(
  db: Client,
  workspaceId: string,
  actionId: string,
): Promise<Handoff | undefined> {
  const [card] = await listHandoffs(db, workspaceId, { limit: 1, actionId });
  return card;
}

/**
 * Re-evaluates the policy for a stored recommendation against current state.
 *
 * This is the single most important function in the API: it is what makes the
 * PRD's "policy-gated outbound actions 100%" target true even when a
 * recommendation has been sitting in the queue for days.
 */
/**
 * The policy decision, with a hand-off let through a full day.
 *
 * The daily gate runs before the capability gate, so once the day's 50
 * actions were spent every manual card read as `rate_limit_daily` and was
 * held, though a hand-off is exempt from that limit (owner's call,
 * 2026-09-24). When the day is the only thing in the way, ask again without
 * it: if the answer is a hand-off, that is the answer.
 */
async function handoffAwareDecision(
  db: Client,
  actor: RequestActor,
  recommendation: repo.RecommendationRow,
  platformEmailEnabled: boolean,
) {
  const decision = await recheckPolicy(db, actor, recommendation, platformEmailEnabled);
  if (decision.gate !== 'rate_limit_daily') return decision;

  const withoutDay = await recheckPolicy(
    db,
    actor,
    recommendation,
    platformEmailEnabled,
    undefined,
    true,
  );
  return isHandoffDecision(withoutDay) ? withoutDay : decision;
}

async function recheckPolicy(
  db: Client,
  actor: RequestActor,
  recommendation: repo.RecommendationRow,
  /**
   * True when this deployment can put email on the wire without the workspace
   * connecting anything — the platform sender.
   *
   * This argument is the fix for the bug that made the whole email channel
   * unusable. `hasConnectedAccount` was read only from `integration_accounts`,
   * a table nothing could write to, so email always evaluated to `manual_only`
   * and the approval queue answered "No connected email account, so this must
   * be done manually." Meanwhile autopilot asked a different question — "is a
   * mailer configured?" — and happily sent the very same message unattended.
   * Two paths, two answers, and the one a human used was the broken one.
   */
  platformEmailEnabled = false,
  /** The action being executed, which must not count against its own limit. */
  excludeActionId?: string,
  /** Evaluate as if nothing had been done today; see `handoffDecisionFor`. */
  ignoreDailyLimit = false,
  /**
   * Evaluate with every pacing gate — the daily cap, the per-prospect and
   * per-address weekly limits and the cooldowns — out of the way. Used by
   * approval, which those limits never refuse: they decide when it is sent.
   */
  ignorePacing = false,
): Promise<PolicyResult & { readonly pacedUntil?: string }> {
  const [person, workspace, campaign, counts, flags, connected, contact] = await Promise.all([
    repo.getPerson(db, recommendation.person_id),
    repo.getWorkspace(db, actor.workspaceId),
    repo.getCampaign(db, actor.workspaceId, recommendation.campaign_id),
    repo.actionCounts(db, actor.workspaceId, recommendation.person_id, excludeActionId),
    repo.featureFlags(db, actor.workspaceId),
    repo.hasConnectedAccount(db, actor.workspaceId, recommendation.network as Network),
    recommendation.network === 'email'
      ? repo.resolveContactAddress(db, recommendation.person_id)
      : Promise.resolve(undefined),
  ]);

  if (!person) throw ApiError.notFound('person');
  if (!campaign) throw ApiError.notFound('campaign');

  const matchKeys = await repo.suppressionKeysForPerson(db, recommendation.person_id);
  const suppressed =
    person.status === 'suppressed' || (await repo.isSuppressed(db, actor.workspaceId, matchKeys));
  const screenedOut = await screenHold(db, actor.workspaceId, recommendation.person_id);

  // Counted against the mailbox rather than the person. Skipped entirely when
  // no address resolves — there is nothing to protect and nothing to count.
  const [addressUsage, replied] = await Promise.all([
    contact
      ? repo.addressCounts(db, actor.workspaceId, contact.address, excludeActionId)
      : Promise.resolve(undefined),
    repo.conversationOpen(db, actor.workspaceId, recommendation.person_id, contact?.address),
  ]);

  const budget = safeJson(campaign.budget_json);

  // The month's allowance, as an input to the engine rather than a check
  // beside it. A limit enforced outside the policy engine is one the approval
  // queue, autopilot and the cadence runner each have to remember separately,
  // and one of them eventually will not.
  const budgetState = await budgetStatus(db, actor.workspaceId);

  const request: PolicyRequest = {
    network: recommendation.network as Network,
    action: recommendation.action as ActionKind,
    approvalMode: campaign.approval_mode as 'draft_and_approve',
    hasConnectedAccount: connected || (recommendation.network === 'email' && platformEmailEnabled),
    personSuppressed: suppressed,
    ...(screenedOut ? { personScreenedOut: screenedOut } : {}),
    personBelievedMinor: person.believed_minor === 1,
    personDeleted: person.status === 'deleted',
    identityConfidence: person.identity_confidence,
    minIdentityConfidence: workspace?.min_outreach_confidence ?? 0.85,
    actionsToday: ignoreDailyLimit ? 0 : counts.today,
    maxActionsPerDay: ignoreDailyLimit
      ? Number.POSITIVE_INFINITY
      : numberOr(budget.maxActionsPerDay, 50),
    actionsToThisProspectThisWeek: counts.thisProspectThisWeek,
    maxActionsPerProspectPerWeek: numberOr(budget.maxActionsPerProspectPerWeek, 1),
    // The cooldown the campaign configured, not only the engine default.
    // `evaluateAddressLimits` already honoured this for the queue's badge, so
    // leaving it out here made the preview and the refusal disagree.
    ...(typeof budget.minHoursBetweenActions === 'number'
      ? { minHoursBetweenActions: budget.minHoursBetweenActions }
      : {}),
    ...(counts.hoursSinceLast === undefined
      ? {}
      : { hoursSinceLastActionToProspect: counts.hoursSinceLast }),
    ...(addressUsage === undefined
      ? {}
      : {
          actionsToThisAddressThisWeek: addressUsage.thisWeek,
          maxActionsPerAddressPerWeek: numberOr(budget.maxActionsPerAddressPerWeek, 1),
          addressShared: contact?.shared === true,
          ...(addressUsage.hoursSinceLast === undefined
            ? {}
            : { hoursSinceLastActionToAddress: addressUsage.hoursSinceLast }),
        }),
    conversationOpen: replied,
    // A `reply` card answers a message that came in. It is the only action
    // the engine's 7b gate lets through on an open thread, and it still
    // needs the approval this route is.
    isFollowUp:
      recommendation.action === 'reply' || recommendation.expected_goal === 'continue_conversation',
    budgetExhausted: budgetState.exhausted,
    featureFlags: flags,
  };

  if (ignorePacing) {
    return evaluatePolicy({
      ...withoutPacing(request),
      maxActionsPerDay: Number.POSITIVE_INFINITY,
    });
  }

  const result = evaluatePolicy(request);
  const pacedUntil = pacingClearsAt(request);
  return pacedUntil ? { ...result, pacedUntil } : result;
}

/** The gates that only decide *when* something goes out, never whether. */
const PACING_GATES: ReadonlySet<string> = new Set([
  'rate_limit_daily',
  'rate_limit_prospect',
  'rate_limit_address',
  'cooldown',
]);

/** True when every refusal in the trace is a pacing gate. */
function onlyPacing(decision: PolicyResult): boolean {
  const refusals = decision.trace.filter((entry) => entry.decision === decision.decision);
  return refusals.length > 0 && refusals.every((entry) => PACING_GATES.has(entry.gate));
}

/** The request with nothing counted against any pacing limit. */
function withoutPacing(request: PolicyRequest): PolicyRequest {
  const {
    hoursSinceLastActionToProspect: _prospect,
    actionsToThisAddressThisWeek: _address,
    hoursSinceLastActionToAddress: _addressLast,
    ...rest
  } = request;
  return { ...rest, actionsToday: 0, actionsToThisProspectThisWeek: 0 };
}

/**
 * When every pacing limit this request breaches has cleared: the next UTC day
 * for the daily cap, the end of the cooldown, a week after the last message
 * for a weekly limit. The latest of them, or undefined when none is breached.
 */
function pacingClearsAt(request: PolicyRequest, nowMs: number = Date.now()): string | undefined {
  const HOUR = 3_600_000;
  const cooldown = request.minHoursBetweenActions ?? DEFAULT_COOLDOWN_HOURS;
  const candidates: number[] = [];

  if (request.actionsToday >= request.maxActionsPerDay) {
    const d = new Date(nowMs);
    candidates.push(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  }

  const last = [request.hoursSinceLastActionToProspect, request.hoursSinceLastActionToAddress];
  for (const elapsed of last) {
    if (elapsed !== undefined && elapsed < cooldown) {
      candidates.push(nowMs + (cooldown - elapsed) * HOUR);
    }
  }

  const weekly: [number | undefined, number | undefined, number | undefined][] = [
    [
      request.actionsToThisProspectThisWeek,
      request.maxActionsPerProspectPerWeek,
      request.hoursSinceLastActionToProspect,
    ],
    [
      request.actionsToThisAddressThisWeek,
      request.maxActionsPerAddressPerWeek ?? DEFAULT_ADDRESS_CAP_PER_WEEK,
      request.hoursSinceLastActionToAddress,
    ],
  ];
  for (const [count, cap, elapsed] of weekly) {
    if (count !== undefined && cap !== undefined && count >= cap) {
      candidates.push(nowMs + Math.max(1, 168 - (elapsed ?? 0)) * HOUR);
    }
  }

  return candidates.length === 0 ? undefined : new Date(Math.max(...candidates)).toISOString();
}

/**
 * Puts one approved email on the wire.
 *
 * Resolves the sender the same way autopilot does — a mailbox from the
 * workspace's pool when it has connected any (the one already talking to this
 * person, else the one with the most room today), the platform sender
 * otherwise — so an approved message and an unattended one leave from the
 * same address and are recorded identically.
 *
 * When every mailbox that could send it is at today's cap, the send is queued
 * for when the caps reset and `deferredUntil` says when. The approval stands;
 * only the moment of sending moves.
 *
 * Returns a report rather than throwing. "No address published for this
 * person" and "the mail server rejected the password" are both things the
 * reviewer needs to read, and a 500 tells them neither.
 */
async function sendEmailAction(
  db: Client,
  options: AppOptions,
  actor: RequestActor,
  actionId: string,
  policyVersion: string,
): Promise<{ sent: boolean; to?: string; reason?: string; deferredUntil?: string }> {
  const action = await queryOne<{ person_id: string }>(
    db,
    'SELECT person_id FROM actions WHERE id = ? AND workspace_id = ?',
    [actionId, actor.workspaceId],
  );

  const sender = await mailerForSend(db, actor.workspaceId, {
    encryptionKey: options.encryptionKey,
    fallback: options.mailer,
    personId: action?.person_id,
  });

  if (sender.kind === 'deferred') {
    const queued = await scheduleEmailDelivery(db, {
      workspaceId: actor.workspaceId,
      actionId,
      actor: { actorKind: 'user', actorId: actor.userId },
      policyVersion,
      retryAt: sender.retryAt,
    });
    return {
      sent: false,
      reason: `${sender.reason}; it will go out after ${queued.runAt}`,
      deferredUntil: queued.runAt,
    };
  }

  if (sender.kind === 'none') {
    return { sent: false, reason: 'no mailbox is connected, so nothing could be sent' };
  }

  const result = await deliverEmailAction(
    {
      db,
      mailer: sender.mailer,
      ...(sender.replyTo ? { replyTo: sender.replyTo } : {}),
      ...(options.appUrl ? { appUrl: options.appUrl } : {}),
      ...(sender.accountId ? { senderAccountId: sender.accountId } : {}),
    },
    {
      workspaceId: actor.workspaceId,
      actionId,
      actor: { actorKind: 'user', actorId: actor.userId },
      policyVersion,
    },
  );

  if (!result.sent && result.retryAt && monthlyOutreachRetryAt(result.reason)) {
    return holdEmailAction(db, actor, actionId, policyVersion, result.retryAt, result.reason);
  }
  return result.sent ? { sent: true, to: result.to } : { sent: false, reason: result.reason };
}

/**
 * An approved email whose send waits for a pacing hold to clear. Queued as a
 * `deliver_email` job for that moment; the job checks suppression, replies
 * and the mailbox caps again when it runs.
 */
async function holdEmailAction(
  db: Client,
  actor: RequestActor,
  actionId: string,
  policyVersion: string,
  holdUntil: string,
  reason = 'approved; held by a sending limit',
): Promise<{ sent: boolean; reason?: string; deferredUntil?: string }> {
  const queued = await scheduleEmailDelivery(db, {
    workspaceId: actor.workspaceId,
    actionId,
    actor: { actorKind: 'user', actorId: actor.userId },
    policyVersion,
    retryAt: holdUntil,
  });
  return {
    sent: false,
    reason: `${reason}, it will go out after ${queued.runAt}`,
    deferredUntil: queued.runAt,
  };
}

/** Networks we can act on through an API; everything else is manual. */
function modeForNetwork(network: Network): 'official_api' | 'manual' | 'crm' | 'customer_managed' {
  if (network === 'crm') return 'crm';
  // Sent through a mailbox the customer owns, which is what the capability
  // matrix has always called this channel.
  if (network === 'email') return 'customer_managed';
  // The member's own session, which is what the capability matrix calls it.
  if (network === 'linkedin') return 'customer_managed';
  if (network === 'x' || network === 'bluesky' || network === 'github') return 'official_api';
  return 'manual';
}

async function parseBody<T extends z.ZodTypeAny>(request: Request, schema: T): Promise<z.infer<T>> {
  let raw: unknown = {};
  try {
    const text = await request.text();
    raw = text.length > 0 ? JSON.parse(text) : {};
  } catch {
    throw ApiError.badRequest('request body must be valid JSON');
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw ApiError.badRequest('request body failed validation', parsed.error.flatten());
  }
  return parsed.data;
}

function clampLimit(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? '50', 10);
  if (!Number.isFinite(value)) return 50;
  return Math.min(200, Math.max(1, value));
}

function safeJson(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** What the queue tells the reviewer about a card it knows will be refused. */
export interface ApprovalHold {
  readonly gate: string;
  readonly reason: string;
  /** The mailbox the message would reach, which is the thing being limited. */
  readonly address: string;
  /** True when that mailbox belongs to the company rather than the person. */
  readonly shared: boolean;
  /** When the hold lifts. Absent for the weekly cap, which has no fixed date. */
  readonly clears_at?: string;
}

/**
 * Works out, ahead of any click, which pending cards the address gates will
 * refuse.
 *
 * This is a *preview*, never a decision: approving still re-runs the whole
 * engine against current state, as it must (PRD §20.9). It exists because the
 * queue was silent about it — a reviewer looking at twenty-eight ready cards
 * behind four shared inboxes had no way to learn that none of them could be
 * approved except by clicking all twenty-eight.
 *
 * Only the address gates are previewed. They are the ones a reviewer cannot
 * infer from the card, because the limit is on a mailbox the card does not
 * name and is shared with colleagues the card does not list. Suppression,
 * confidence and per-prospect limits are all facts about the person in front
 * of them.
 */
function addressHolds(
  usage: readonly repo.PendingAddressUsage[],
  budgets: ReadonlyMap<string, string>,
): ReadonlyMap<string, { readonly hold: ApprovalHold; readonly hasDraft: boolean }> {
  const holds = new Map<string, { hold: ApprovalHold; hasDraft: boolean }>();

  for (const row of usage) {
    const budget = safeJson(budgets.get(row.campaignId) ?? '{}');

    const breaches = evaluateAddressLimits({
      actionsThisWeek: row.thisWeek,
      maxPerWeek: numberOr(budget.maxActionsPerAddressPerWeek, 1),
      shared: row.shared,
      ...(row.hoursSinceLast === undefined ? {} : { hoursSinceLast: row.hoursSinceLast }),
      ...(typeof budget.minHoursBetweenActions === 'number'
        ? { cooldownHours: budget.minHoursBetweenActions }
        : {}),
    });

    // The engine reports the last restriction when several fire, so the
    // preview shows the last one too — otherwise the badge and the refusal
    // would name different gates for the same card.
    const breach = breaches.at(-1);
    if (!breach) continue;

    holds.set(row.recommendationId, {
      hasDraft: row.hasDraft,
      hold: {
        gate: breach.gate,
        reason: breach.reason,
        address: row.address,
        shared: row.shared,
        ...(breach.clearsInHours === undefined
          ? {}
          : { clears_at: new Date(Date.now() + breach.clearsInHours * 3_600_000).toISOString() }),
      },
    });
  }

  return holds;
}

/** Accepts a JSON array of strings, or a comma-separated string. */
function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') return value.split(',');
  return [];
}

/** A JSON array-of-strings column, or `[]` when it is empty or unreadable. */
function parseStringArray(json: string | null): string[] {
  if (!json) return [];
  try {
    return stringList(JSON.parse(json));
  } catch {
    return [];
  }
}

/** A transparent 1×1 GIF, the smallest image every mail client will render. */
const PIXEL_GIF = Uint8Array.from(
  atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),
  (char) => char.charCodeAt(0),
);

/**
 * Whether this campaign belongs to the caller's workspace.
 *
 * Read routes need it explicitly: the loaders below answer "no targets" for a
 * campaign in someone else's workspace and for one that does not exist, which
 * is the right default for the worker and the wrong answer for an API that
 * should say 404.
 */
async function campaignInWorkspace(
  db: Client,
  workspaceId: string,
  campaignId: string,
): Promise<boolean> {
  const row = await queryOne<{ id: string }>(
    db,
    'SELECT id FROM campaigns WHERE id = ? AND workspace_id = ?',
    [campaignId, workspaceId],
  );

  return row !== undefined;
}

/**
 * Refuses outbound work from an unconfirmed address.
 *
 * The gate is on sending, not on signing in: someone should be able to add
 * prospects and read evidence while the mail is in flight. It sits here
 * rather than in the policy engine deliberately — the engine decides what a
 * network permits, and account state is not a policy question.
 *
 * A service token has no user, so this cannot apply to it; machine callers
 * are authorised by holding the token.
 */
async function requireVerifiedEmail(
  db: Client,
  actor: RequestActor,
  action = 'sending anything',
): Promise<void> {
  if (actor.userId === 'usr_service') return;
  if (await isEmailVerified(db, actor.userId)) return;

  throw new ApiError(403, 'email_unverified', `confirm your email address before ${action}`);
}

/**
 * Accepts what people actually paste.
 *
 * A profile URL, an `@handle` and a bare username all mean the same thing to
 * the person typing, so all three are normalised to the handle rather than
 * rejected as invalid input.
 */
function normalizeHandle(value: unknown): string {
  if (typeof value !== 'string') return '';

  const trimmed = value.trim();
  const url = trimmed.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#]+)/i);
  return (url?.[1] ?? trimmed).replace(/^@/, '').replace(/\/+$/, '');
}

/**
 * Returns the workspace's campaign, provisioning one if it has none.
 *
 * Registration now creates an offering and campaign up front, but accounts
 * made before that have neither, and an existing user hitting "add prospect"
 * must not get an error telling them to create something the UI does not yet
 * expose. Backfilling here keeps the failure mode out of the product.
 */
async function ensureDefaultCampaign(db: Client, workspaceId: string): Promise<string> {
  const existing = await queryOne<{ id: string }>(
    db,
    `SELECT id FROM campaigns WHERE workspace_id = ?
      ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_at ASC LIMIT 1`,
    [workspaceId],
  );
  if (existing) return existing.id;

  const stamp = now();
  const offering = await queryOne<{ id: string }>(
    db,
    'SELECT id FROM offerings WHERE workspace_id = ? ORDER BY created_at ASC LIMIT 1',
    [workspaceId],
  );

  let offeringId = offering?.id;
  if (!offeringId) {
    offeringId = newId('offering');
    await db.execute({
      sql: `INSERT INTO offerings (id, workspace_id, name, category, description, created_at, updated_at)
            VALUES (?, ?, 'Your offering', 'unspecified', ?, ?, ?)`,
      args: [
        offeringId,
        workspaceId,
        'Describe what you sell here. Every draft is grounded in this text.',
        stamp,
        stamp,
      ],
    });
  }

  const campaignId = newId('campaign');
  await db.execute({
    sql: `INSERT INTO campaigns (id, workspace_id, name, offering_id, approval_mode, status,
                                 created_at, updated_at, started_at)
          VALUES (?, ?, 'First campaign', ?, 'draft_and_approve', 'active', ?, ?, ?)`,
    args: [campaignId, workspaceId, offeringId, stamp, stamp, stamp],
  });

  return campaignId;
}

/**
 * Constant-time string comparison, so a service token cannot be recovered by
 * timing how long a rejection takes.
 */
function timingSafeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;

  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

export { POLICY_VERSION };

/** `maxScore` and `sort` for an imported-lead pick, from a body or a query string. */
function pickSeoOptions(raw: Record<string, unknown>): {
  maxScore?: number;
  sort?: 'weak_seo' | 'rank';
} {
  const maxScore =
    raw.maxScore === undefined || raw.maxScore === '' ? Number.NaN : Number(raw.maxScore);
  if (raw.sort !== undefined && raw.sort !== 'weak_seo' && raw.sort !== 'rank') {
    throw ApiError.badRequest('sort must be weak_seo or rank');
  }
  return {
    ...(Number.isFinite(maxScore) ? { maxScore: Math.max(0, Math.min(100, maxScore)) } : {}),
    ...(raw.sort ? { sort: raw.sort as 'weak_seo' | 'rank' } : {}),
  };
}
