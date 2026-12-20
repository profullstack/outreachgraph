#!/usr/bin/env bun
/**
 * The single OutreachGraph process.
 *
 * One container, one public port, three responsibilities:
 *
 *   /api/v1/*, /health/*  → the Hono API, in-process
 *   everything else       → the Next.js PWA, a child process on loopback
 *   background loop       → signal expiry, deletion jobs, session pruning
 *
 * Next ships its own server and there is no supported way to mount it inside
 * another Bun server, so it runs as a child on 127.0.0.1 and this process
 * proxies to it. The child is never exposed; only this listener binds a
 * public port.
 *
 * The worker loop runs here rather than as a separate service. It is a
 * single-instance loop by design — two copies would both claim the same
 * pending deletion job — so scaling this container horizontally would need
 * the loop split back out behind a lock.
 */

import { readFileSync } from 'node:fs';
import {
  closeDatabase,
  getDatabase,
  migrate,
  migrationsDir,
  openRawHandle,
  queryAll,
} from '@outreachgraph/db';
import {
  C0mputeModel,
  ClaudeModel,
  FallbackModel,
  GeminiModel,
  OpenAIModel,
  isBudgetExhausted,
  type FallbackEntry,
} from '@outreachgraph/ai';
import { ImapReader, ResendMailer, startOutreachEmailQueue } from '@outreachgraph/email';
import { chovyConfig } from '@outreachgraph/ideas';
import { CoinPayClient } from '@outreachgraph/payments';
import { SecretVault, secretKeyFromEnv } from '@outreachgraph/secrets';
import { createApp } from '../../api/src/app';
import { codeOptionsFromEnv, codeServicesFor } from '../../api/src/credit-codes';
import { prunePasswordResetTokens, pruneSessions } from '../../api/src/auth';
import { sendDueCrmMail } from '../../api/src/crm';
import { syncCrmFromOutreach, workspacesNeedingCrmSync } from '../../api/src/crm-sync';
import { draftIntroCards, sendIntroDigests } from '../../api/src/intro-drafts';
import { rearmUnattendedKeys } from '../../api/src/unattended-keys';
import { verifyOpenAccessBearer } from '../../api/src/openaccess';
import { runBootstrapProductJob } from '../../api/src/bulk-products';
import { runCampaignSources } from '../../api/src/campaign-source';
import { runContentRadar } from '../../api/src/content-radar';
import { runDueWorkflows } from '../../api/src/workflows';
import { routesToApi } from './routing';
import {
  drainQueue,
  emitEvent,
  expireSignals,
  audienceReaderFor,
  listeningCampaigns,
  autoApproveInternal,
  enrichContact,
  findEmail,
  archiveUnsendableEmailRecommendations,
  sweepFindEmail,
  workspacesAwaitingEmailSearch,
  workspacesWithUnsendableEmailRecommendations,
  sweepAudienceWatches,
  sweepContactEnrichment,
  workspacesAwaitingEnrichment,
  workspacesWithAudienceWatches,
  scanIdeas,
  workspacesDueForIdeaScan,
  monitorsDueForScan,
  provisionLeadMonitors,
  retuneLeadMonitors,
  autoDraftLeadReplies,
  scanLeadMonitor,
  sendCommunityLeadDigest,
  workspacesWithLeadDigests,
  processDeletion,
  resolveJobPost,
  workspacesWithInternalBacklog,
  pruneWorkflowEvents,
  createWebhookHub,
  registerWebhookHub,
  runCrmSync,
  regenerateRecommendations,
  rescoreProspect,
  reseedIdleCampaigns,
  runAutopilot,
  applyProjectBudgets,
  sweepProfilePhotos,
  workspacesAwaitingPhotos,
  runCadences,
  promoteAbWinners,
  sweepBlacklists,
  runPlanner,
  scanListSources,
  bumpQuietThreads,
  runCrawlJob,
  runDiscoveryJob,
  runNichedbDiscoveryJob,
  runOpenProfileJob,
  loadImapCredentials,
  receiveReplies,
  runListening,
  sendDailyDigest,
  sendLeadAlerts,
  readableMailboxes,
  recordReplyCheck,
  runWarmupInbox,
  runWarmupSends,
  type ListeningTargets,
  type QueuedJob,
  runEmailDelivery,
  runSocialDelivery,
  triageReply,
  checkLinkedInAcceptances,
  linkedInSessionForWorkspace,
  workspacesWithLinkedInSession,
  enrichLeads,
  workspacesAwaitingLeadEnrichment,
  type FinderSlot,
  type LeadEnrichDeps,
  runBlueskyAutopilot,
  sweepLeadSources,
  retireExcludedImports,
  LEAD_IMPORT_DAILY_TOTAL,
  refreshStaleCompanies,
  runSiteAuditJob,
  runSiteAuditRound,
  loadWorkspaceSeal,
} from '@outreachgraph/pipeline';
import {
  BlueskyFeedSource,
  BlueskyProvider,
  createSmtpProber,
  NostrSource,
  ContactOutEmailFinder,
  HunterEmailFinder,
  PeopleDataLabsClient,
  PublishedEmailFinder,
  SerperClient,
  RedditSource,
  RssSource,
  SiteProvider,
  SeoRankClient,
  ValueSerpClient,
  type FeedSource,
} from '@outreachgraph/providers';

const PORT = Number(process.env.PORT ?? 8080);
const WEB_PORT = Number(process.env.WEB_PORT ?? 3001);
const TICK_MS = Number(process.env.WORKER_TICK_MS ?? 60_000);

/**
 * How often a mailbox is read, as opposed to how often the worker ticks.
 *
 * Five minutes because a reply is not urgent — the thing it must beat is the
 * next outreach send, not the reader's patience — and an IMAP login per
 * workspace per minute is a great deal of connection churn for a mailbox that
 * receives a handful of replies a day.
 */
const RECEIVE_POLL_MS = Number(process.env.RECEIVE_POLL_MS ?? 300_000);
/** How often A/B tests are checked for a decision. */
const AB_SWEEP_MS = 3_600_000;
const lastAbSweepAt = new Map<string, number>();
const lastBumpSweepAt = new Map<string, number>();
const lastPlannerSweepAt = new Map<string, number>();
const lastListSourceSweepAt = new Map<string, number>();
const lastBlacklistSweepAt = new Map<string, number>();

/** Last successful poll per workspace, so the slower clock survives a tick. */
const lastPolledAt = new Map<string, number>();
let lastWarmupSweepAt = 0;
const ENVIRONMENT = process.env.NODE_ENV ?? 'development';

const db = getDatabase();

// --------------------------------------------------------------- migrations
/**
 * Migrations run at boot, before anything serves.
 *
 * This is safe here specifically because the deployment is one container
 * pinned to one replica — the concern with boot-time migrations is several
 * replicas racing, which cannot happen while `numReplicas` is 1. It also
 * removes a manual release step that is easy to forget, and forgetting it
 * means the app answers requests against a schema that is not there.
 *
 * Set RUN_MIGRATIONS=false to take over that responsibility elsewhere.
 */
if (process.env.RUN_MIGRATIONS !== 'false') {
  try {
    const result = await migrate(db, migrationsDir(db));
    if (result.applied.length > 0) {
      console.log(`applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`);
    } else {
      console.log(`schema up to date (${result.skipped.length} migrations)`);
    }
  } catch (error) {
    // Serving against an unmigrated schema produces confusing 500s on every
    // route; failing to start is the honest outcome.
    console.error('migrations failed; refusing to start', error);
    process.exit(1);
  }
}

// -------------------------------------------------------------------- model
/**
 * The composer is optional infrastructure.
 *
 * Without a key the product still works: signals are ingested, prospects
 * resolved, recommendations scored and queued — the reviewer writes the
 * message. Refusing to boot over a missing key would take the whole system
 * down for a feature that is, by design, allowed to produce nothing.
 */
/**
 * Which provider leads, and which ones back it up.
 *
 * `MODEL_CHAIN` is a comma list of provider names in preference order, e.g.
 * `openai,anthropic`. It exists because the right leader is a billing
 * decision, not an architectural one: drafting one short email per prospect is
 * the highest-volume model call the product makes, and a frontier model is
 * simply the wrong tool for it. Naming the order in the environment lets that
 * be changed without a deploy, and a provider left out of the list is not
 * built at all — the cheap chain stays cheap rather than quietly falling
 * through to an expensive one.
 *
 * Unset, Gemini (Flash-Lite) leads (2026-10-17): the cheapest capable model in
 * the chain and the only key with money behind it that day (OpenAI at zero
 * credits, Anthropic out of balance), so every crawl, research read and draft
 * was paying a failed round trip to OpenAI first. OpenAI and Anthropic stay as
 * fallbacks. `GEMINI_MODEL` picks the Gemini model (default Flash-Lite, below).
 */
//
// c0mpute leads (2026-11-02): OutreachGraph prefers c0mpute for inference and
// may not fall back to a paid provider without approval, so it needs no key
// and is built unless C0MPUTE=off. It answers only from peer nodes (a hosted
// fallback is refused), so the paid links after it are reached only when a
// key for them is set.
const DEFAULT_CHAIN_ORDER = ['c0mpute', 'gemini', 'openai', 'anthropic', 'workersai'] as const;

/** How long c0mpute may take before the chain moves on (default 5 minutes for background jobs). */
let c0mputeTimeoutMs: number | undefined;

const builders: Record<string, () => FallbackEntry | undefined> = {
  c0mpute: () =>
    process.env.C0MPUTE === 'off'
      ? undefined
      : {
          name: 'c0mpute',
          model: new C0mputeModel({
            ...(process.env.C0MPUTE_URL ? { baseUrl: process.env.C0MPUTE_URL } : {}),
            ...(process.env.C0MPUTE_MODEL ? { model: process.env.C0MPUTE_MODEL } : {}),
            ...(process.env.C0MPUTE_API_KEY ? { apiKey: process.env.C0MPUTE_API_KEY } : {}),
            p2pOnly: process.env.C0MPUTE_P2P_ONLY !== 'false',
            ...(c0mputeTimeoutMs ? { timeoutMs: c0mputeTimeoutMs } : {}),
          }),
        },
  anthropic: () =>
    process.env.ANTHROPIC_API_KEY
      ? {
          name: 'anthropic',
          model: new ClaudeModel({
            ...(process.env.ANTHROPIC_MODEL ? { model: process.env.ANTHROPIC_MODEL } : {}),
          }),
        }
      : undefined,
  openai: () =>
    process.env.OPENAI_API_KEY
      ? {
          name: 'openai',
          model: new OpenAIModel({
            ...(process.env.OPENAI_MODEL ? { model: process.env.OPENAI_MODEL } : {}),
          }),
        }
      : undefined,
  gemini: () =>
    process.env.GEMINI_API_KEY
      ? {
          name: 'gemini',
          // Flash-Lite unless GEMINI_MODEL says otherwise. Measured in prod
          // 2026-10-17 on five real team pages: the same people extracted as
          // Flash, but ~66 output tokens a call against Flash's ~1,700 (Flash
          // thinks by default, billed as output) and ~0.7 s against ~12 s.
          model: new GeminiModel({ model: process.env.GEMINI_MODEL ?? 'gemini-flash-lite-latest' }),
        }
      : undefined,
  // Cloudflare Workers AI through its OpenAI-compatible endpoint. The last
  // link: on 2026-10-28 Gemini hit its spend cap while OpenAI and Anthropic
  // were already out of credit, and every crawl, profile read and draft in
  // every workspace stopped. Workers AI is billed on the Cloudflare account
  // Infernet already falls back to, so the queue keeps moving.
  workersai: () =>
    process.env.WORKERS_AI_TOKEN && process.env.WORKERS_AI_ACCOUNT_ID
      ? {
          name: 'workersai',
          model: new OpenAIModel({
            apiKey: process.env.WORKERS_AI_TOKEN,
            endpoint: `https://api.cloudflare.com/client/v4/accounts/${process.env.WORKERS_AI_ACCOUNT_ID}/ai/v1/chat/completions`,
            model: process.env.WORKERS_AI_MODEL ?? '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
          }),
        }
      : undefined,
};

const requestedOrder = (process.env.MODEL_CHAIN ?? '')
  .split(',')
  .map((name) => name.trim().toLowerCase())
  .filter(Boolean);

// An unrecognised name is louder than it is fatal: booting with a silently
// shorter chain is how a deployment ends up with no composer and no clue why.
for (const name of requestedOrder) {
  if (!(name in builders)) console.log(`MODEL_CHAIN: ignoring unknown provider "${name}"`);
}

// c0mpute leads whatever MODEL_CHAIN names (C0MPUTE=off is the only way out):
// the chain is a repo secret synced on every deploy, and one written before
// c0mpute existed would otherwise keep a keyless deployment with no model.
const order = [
  'c0mpute',
  ...(requestedOrder.length > 0 ? requestedOrder : [...DEFAULT_CHAIN_ORDER]).filter(
    (name) => name !== 'c0mpute',
  ),
];

function buildChain(): FallbackEntry[] {
  const built: FallbackEntry[] = [];
  for (const name of order) {
    const entry = builders[name]?.();
    if (entry && !built.some((existing) => existing.name === entry.name)) built.push(entry);
  }
  return built;
}

const chain = buildChain();

// The same chain for someone waiting on a page (the public buyer preview):
// c0mpute gets a short timeout so the fallback still helps them, as the house
// rule asks. Background jobs keep the patient chain above.
c0mputeTimeoutMs = Number(process.env.C0MPUTE_INTERACTIVE_TIMEOUT_MS ?? 100_000);
const interactiveChain = buildChain();
// Daily reporting should not wait for an expensive fallback or a slow peer.
// Only anonymous aggregate campaign counts are sent to this model.
c0mputeTimeoutMs = 20_000;
const digestModel = builders.c0mpute?.()?.model;
c0mputeTimeoutMs = undefined;
const interactiveModel =
  interactiveChain.length > 0
    ? new FallbackModel(interactiveChain, {
        onFallback: (attempt) =>
          console.log(
            `interactive model fallback: ${attempt.provider} unavailable — ${attempt.reason ?? ''}`,
          ),
      })
    : undefined;

const model =
  chain.length > 0
    ? new FallbackModel(chain, {
        onFallback: (attempt) =>
          console.log(`model fallback: ${attempt.provider} unavailable — ${attempt.reason ?? ''}`),
      })
    : undefined;

if (model) console.log(`model chain: ${model.providers.join(' -> ')}`);
else console.log('no model key configured: drafting disabled, queue still runs');

/**
 * Account email.
 *
 * Same shape as the model above: absent credentials degrade to logging rather
 * than to a refusal to boot. A verification link printed in the container log
 * is recoverable; a container that will not start is not.
 */
const mailer =
  process.env.RESEND_API_KEY && process.env.EMAIL_FROM
    ? new ResendMailer({
        apiKey: process.env.RESEND_API_KEY,
        from: process.env.EMAIL_FROM,
      })
    : undefined;

if (!mailer) console.log('no RESEND_API_KEY/EMAIL_FROM: verification links are logged, not sent');

/**
 * Outreach email: @profullstack/email-queue (BullMQ on Redis, audit in
 * Postgres). Every SMTP send goes through it, each mailbox only as its own login.
 *
 * Problems (no EMAIL_QUEUE_REDIS_URL, no EMAIL_QUEUE_ENCRYPTION_KEY, no
 * Postgres) are logged here and leave outreach email OFF: every send is
 * refused with CONFIG_INVALID and nothing falls back to direct SMTP or to
 * Resend. The rest of the product still boots. Workers start per mailbox on
 * first use (passwords are sealed until the workspace unlocks) and are closed
 * on SIGTERM below.
 */
const emailQueueHandle = openRawHandle();
const emailQueue = (
  await startOutreachEmailQueue({
    env: process.env,
    sql: emailQueueHandle.kind === 'postgres' ? emailQueueHandle.pool : undefined,
  })
).queue;

/**
 * Unlocks mailbox credentials a workspace has stored.
 *
 * A bad key is fatal on purpose, unlike an absent one. Absent means "nobody
 * has connected a mailbox here yet", which is a normal state for a fresh
 * deployment. Present-but-wrong means every stored credential silently reads
 * as no-account, and a product that quietly stops sending is worse than one
 * that refuses to start.
 */
const webhookKey = secretKeyFromEnv();

if (!webhookKey) {
  console.log('no SECRET_ENCRYPTION_KEY: outbound webhooks are off');
}

/**
 * Customer credentials (seal v2): sealed per workspace, opened only while the
 * workspace owner has unlocked (POST /api/v1/keys/unlock). This process holds
 * unlocked keys in memory only; a restart locks every workspace and their
 * autopilot waits. SECRET_ENCRYPTION_KEY is read for these only by the
 * one-shot migration, and not at all once LEGACY_KEY_MIGRATION=off.
 */
const encryptionKey = new SecretVault({
  loadSeal: (workspaceId) => loadWorkspaceSeal(db, workspaceId),
  legacyKey: webhookKey,
  legacyMigration: (process.env.LEGACY_KEY_MIGRATION ?? 'on').toLowerCase() !== 'off',
});

// Outbound webhooks: the @profullstack/webhooks hub, started once here. It
// drains due deliveries every 5 s and prunes the month-old log itself.
// Without the key nothing can be decrypted to send, so it is not started.
const webhookHub = webhookKey
  ? registerWebhookHub(
      db,
      createWebhookHub(db, { encryptionKey: webhookKey, log: (message) => console.log(message) }),
    ).start()
  : undefined;

/**
 * Pictures of leads, by search.
 *
 * Optional: crawls, public profile enrichment and Gravatar also supply photos.
 * Each search lookup is a paid request, so the sweep is
 * capped per workspace per day as well as per tick.
 */
const valueSerp = process.env.VALUESERP_API_KEY
  ? new ValueSerpClient({ apiKey: process.env.VALUESERP_API_KEY })
  : undefined;
const photoFinder = valueSerp;

/**
 * The job-post intake's search: postings by keyword, people by company. The
 * same ValueSERP account; without it postings can still be pasted and read.
 */
const jobSearcher = valueSerp;

/**
 * Buyer leads' web source: the same ValueSERP account with a longer per-query
 * timeout, since its site: queries over a week of results take 8-60 s.
 */
const leadSearcher = process.env.VALUESERP_API_KEY
  ? new ValueSerpClient({ apiKey: process.env.VALUESERP_API_KEY, searchTimeoutMs: 90_000 })
  : undefined;
/**
 * Custom workflows' job-board search. Runs beside the tick and behind a 202, so
 * it can wait as long as ValueSERP's site: queries really take (40-120 s; a
 * minute's timeout lost every search on the first production run).
 */
const workflowSearcher = process.env.VALUESERP_API_KEY
  ? new ValueSerpClient({ apiKey: process.env.VALUESERP_API_KEY, searchTimeoutMs: 150_000 })
  : undefined;
if (!jobSearcher)
  console.log('no VALUESERP_API_KEY: job posts are read but nobody is searched for');

/**
 * The Idea Generator's Build it hands an idea to chovy.com, which builds the
 * app on our own stack. Without the secret, ideas are found and ranked but
 * cannot be handed off.
 */
let ideaScanRunning = false;
// Lead importers (packages/pipeline/src/lead-sources): open lists into the
// shared companies table, each source on its own cap. LEAD_IMPORTS=off stops
// them; LEAD_IMPORT_DAILY_TOTAL caps all of them together per UTC day.
const leadImportsOn = process.env.LEAD_IMPORTS !== 'off';
const leadImportDailyTotal = Number(process.env.LEAD_IMPORT_DAILY_TOTAL ?? LEAD_IMPORT_DAILY_TOTAL);
let leadImportRunning = false;
/** Buyer-lead monitors scan beside the tick, one at a time, like idea scans. */
let leadScanRunning = false;
/**
 * The Content Radar: each product's niche read daily for what got attention,
 * hooks named, the best turned into posts (auto-posted by myna where allowed),
 * storyboards and image cards. CONTENT_RADAR=off stops it.
 */
let contentRadarRunning = false;
const contentRadarOn = process.env.CONTENT_RADAR !== 'off';
/**
 * Custom workflows run beside the tick too. A run's job-board searches take
 * 60-120 s each, and the first deploy ran them inside the tick, which held the
 * send sweep and everything after it for minutes.
 */
let workflowsRunning = false;
const chovy = chovyConfig();
if (!chovy) console.log('no CHOVY_CAMPAIGN_SECRET: ideas are found and ranked, Build it is off');

const photoLookupsPerDay = Number(process.env.PHOTO_LOOKUPS_PER_DAY ?? 300);

/**
 * Lead enrichment: a lead's missing name, job title and LinkedIn. Names from
 * the address are free and always on; the LinkedIn search is the same
 * ValueSERP account (a shorter per-request timeout, since a sweep at
 * concurrency ten would rather drop a slow query than wait a minute on it);
 * People Data Labs only with PDL_API_KEY. Both are capped per workspace per
 * day, and a 402 pauses that provider until the next UTC day.
 */
const leadEnrichment: LeadEnrichDeps = {
  db,
  ...(process.env.VALUESERP_API_KEY
    ? {
        searcher: new ValueSerpClient({
          apiKey: process.env.VALUESERP_API_KEY,
          searchTimeoutMs: 45_000,
        }),
      }
    : {}),
  ...(process.env.PDL_API_KEY
    ? { pdl: new PeopleDataLabsClient({ apiKey: process.env.PDL_API_KEY }) }
    : {}),
  searchesPerDay: Number(process.env.LINKEDIN_SEARCHES_PER_DAY ?? 300),
  pdlPerDay: Number(process.env.PDL_LOOKUPS_PER_DAY ?? 3),
  concurrency: Number(process.env.LEAD_ENRICH_CONCURRENCY ?? 10),
};
if (!leadEnrichment.pdl) console.log('no PDL_API_KEY: lead enrichment uses addresses and search');
let leadEnrichmentRunning = false;

/**
 * seo.rank audits of every lead's homepage. Our own service on this box,
 * reached locally: from inside the container that is host nginx on the docker
 * bridge gateway with `Host: seo.rank` (SEORANK_URL + SEORANK_HOST), since
 * seo.rank is a Moshpit name dev2 cannot resolve.
 *
 * SEO_AUDITS_PER_ROUND every SEO_AUDIT_ROUND_MS (default 30 a minute, at most
 * 43,200 a day) audits every company, imports included (~14k a day), inside
 * the key's 50,000/day. Measured 2026-10-17: seo.rank does ~75-100 keyed
 * audits a minute at concurrency 4 (p50 ~2 s, p90 ~8 s, ~20 ms CPU and a
 * ~290 KB page each), so 30/min is about a third of its ceiling. Concurrency
 * 4 stays under seo.rank's keyed gate (6).
 */
const seoAuditor = process.env.SEORANK_API_KEY
  ? new SeoRankClient({
      apiKey: process.env.SEORANK_API_KEY,
      ...(process.env.SEORANK_URL ? { baseUrl: process.env.SEORANK_URL } : {}),
      ...(process.env.SEORANK_HOST ? { host: process.env.SEORANK_HOST } : {}),
    })
  : undefined;
const SEO_AUDITS_PER_ROUND = Number(process.env.SEO_AUDITS_PER_ROUND ?? 30);
const SEO_AUDIT_ROUND_MS = Number(process.env.SEO_AUDIT_ROUND_MS ?? 60_000);
const SEO_AUDIT_CONCURRENCY = Number(process.env.SEO_AUDIT_CONCURRENCY ?? 4);
if (!seoAuditor) console.log('no SEORANK_API_KEY: site audits are queued but not run');

/**
 * Re-reading known companies, stalest first: COMPANY_REFRESH_PER_DAY spread
 * over the hours (default 150 a day, so the ~2,200 companies with people in a
 * campaign turn over in about a fortnight, then monthly).
 */
const COMPANY_REFRESH_PER_DAY = Number(process.env.COMPANY_REFRESH_PER_DAY ?? 150);
const COMPANY_REFRESH_STALE_DAYS = Number(process.env.COMPANY_REFRESH_STALE_DAYS ?? 30);
let lastCompanyRefreshAt = 0;

if (!photoFinder)
  console.log('no VALUESERP_API_KEY: lead photos come from public profiles and crawls');

// ------------------------------------------------------------- find_email
/**
 * The RCPT prober for `find_email`, unless turned off.
 *
 * On by default because it degrades on its own: Railway, like most cloud
 * hosts, blocks outbound port 25, and the prober notices after three failed
 * connections and stops asking for an hour. The job then verifies by MX and
 * the learned domain pattern alone. `FIND_EMAIL_SMTP_PROBE=off` skips even
 * those three attempts, for a host where the answer is already known.
 *
 * The EHLO name should be a domain we own, because a server that checks it
 * will refuse a stranger's.
 */
const smtpProber =
  process.env.FIND_EMAIL_SMTP_PROBE === 'off'
    ? undefined
    : createSmtpProber({
        ...(process.env.SMTP_PROBE_HELO ? { helo: process.env.SMTP_PROBE_HELO } : {}),
        ...(process.env.SMTP_PROBE_FROM !== undefined ? { from: process.env.SMTP_PROBE_FROM } : {}),
      });

/**
 * Free-tier email finders for `find_email`, in the order they are asked.
 *
 * Only reached when the domain's own pattern and mail servers could not
 * settle an address, and only on keys that cost nothing: Serper's 2,500 free
 * searches for an address a page printed next to the name (ValueSERP stands in,
 * on a small daily cap, when there is no Serper key), Hunter's 50 free finds a
 * month, ContactOut's 30 once. Quotas are counted across every workspace,
 * because the free allowance is the account's, and kept under the real
 * limits. Every answer is checked against the person's name and the domain's
 * mail servers before the sender may use it.
 */
const emailFinders: FinderSlot[] = [];
if (process.env.SERPER_API_KEY) {
  emailFinders.push({
    finder: new PublishedEmailFinder(new SerperClient({ apiKey: process.env.SERPER_API_KEY })),
    perDay: Number(process.env.FINDER_SEARCHES_PER_DAY ?? 80),
    perMonth: Number(process.env.FINDER_SEARCHES_PER_MONTH ?? 2_000),
  });
} else if (process.env.VALUESERP_API_KEY) {
  emailFinders.push({
    finder: new PublishedEmailFinder(
      new ValueSerpClient({ apiKey: process.env.VALUESERP_API_KEY, searchTimeoutMs: 45_000 }),
      'valueserp',
    ),
    perDay: Number(process.env.FINDER_VALUESERP_PER_DAY ?? 25),
    perMonth: Number(process.env.FINDER_VALUESERP_PER_MONTH ?? 600),
  });
}
if (process.env.HUNTER_API_KEY) {
  emailFinders.push({
    finder: new HunterEmailFinder({ apiKey: process.env.HUNTER_API_KEY }),
    perDay: Number(process.env.FINDER_HUNTER_PER_DAY ?? 3),
    perMonth: Number(process.env.FINDER_HUNTER_PER_MONTH ?? 45),
  });
}
if (process.env.CONTACTOUT_API_KEY) {
  emailFinders.push({
    finder: new ContactOutEmailFinder({ apiKey: process.env.CONTACTOUT_API_KEY }),
    perDay: Number(process.env.FINDER_CONTACTOUT_PER_DAY ?? 2),
    perMonth: Number(process.env.FINDER_CONTACTOUT_PER_MONTH ?? 25),
  });
}
console.log(
  `find_email finders: ${emailFinders.map((slot) => slot.finder.name).join(', ') || 'none'}`,
);

/**
 * The feed clients for one campaign's own targets.
 *
 * The split here is deliberate, and it is the whole point of this function.
 * *Where* to listen — which subreddits, which feeds — comes from the campaign,
 * because two workspaces on this container sell different things to different
 * people and sharing a set of communities makes at most one of them right.
 * *How* to reach a network — user agents, tokens, relay hosts — comes from the
 * environment, because that is infrastructure and genuinely is per-deployment.
 *
 * Listening previously read its targeting from `LISTEN_SUBREDDITS` and
 * `LISTEN_RSS_FEEDS`, which put both halves in the environment and quietly
 * cross-wired every workspace. Those variables are gone; targeting now lives on
 * `campaign_filters` (migration 0012) and is edited per campaign in setup.
 */
function buildListeningSources(targets: ListeningTargets): FeedSource[] {
  const enabled = new Set<string>(targets.sources);
  const sources: FeedSource[] = [];

  if (enabled.has('reddit')) {
    sources.push(
      new RedditSource({
        subreddits: targets.subreddits,
        ...(process.env.REDDIT_USER_AGENT ? { userAgent: process.env.REDDIT_USER_AGENT } : {}),
        ...(process.env.REDDIT_ACCESS_TOKEN
          ? { accessToken: process.env.REDDIT_ACCESS_TOKEN }
          : {}),
      }),
    );
  }

  // A feed source with no feeds polls nothing, so it is left out rather than
  // constructed: an empty RSS client in the list reads as working listening.
  if (enabled.has('rss') && targets.feeds.length > 0) {
    sources.push(new RssSource({ feedUrls: targets.feeds }));
  }

  if (enabled.has('bluesky')) sources.push(new BlueskyFeedSource());

  if (enabled.has('nostr')) {
    const relays = splitList(process.env.LISTEN_NOSTR_RELAYS);
    sources.push(new NostrSource(relays.length > 0 ? { relays } : {}));
  }

  return sources;
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Where the links in outbound email point.
 *
 * `APP_URL` unset used to mean `http://localhost:8080`, which is right in
 * development and useless everywhere else — and because a send failure is
 * audited but a *delivered* mail is not, production spent a week mailing real
 * people a link to their own machine with nothing anywhere saying so.
 *
 * Railway always supplies the public hostname, so on a deployed service the
 * fallback is derivable rather than guessed. The localhost default survives
 * only where it is correct.
 */
const appUrl =
  process.env.APP_URL ??
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : undefined);

if (!appUrl && ENVIRONMENT === 'production') {
  console.log(
    'APP_URL is unset and no public domain is known: email links will point at localhost',
  );
} else if (!process.env.APP_URL && appUrl) {
  console.log(`APP_URL unset; email links will use ${appUrl}`);
}

/**
 * Which commit is actually serving.
 *
 * `/` and `/health/live` have always been able to report this, and in
 * production they never did: `COMMIT_HASH` is not a variable anything sets, so
 * the field was simply absent and there was no way to tell what a deploy was
 * running without opening the dashboard. That is the one question worth asking
 * of a deployment you have just pushed to.
 *
 * Railway stamps the deployed SHA into every service it builds from a repo, so
 * taking it from there needs no configuration and cannot drift from what is
 * running. `COMMIT_HASH` stays the override for anything deployed another way.
 */
const commitHash = process.env.COMMIT_HASH ?? process.env.RAILWAY_GIT_COMMIT_SHA;

/** This server's own package version, for /health; the image need not set APP_VERSION. */
function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Selling credits, if this deployment has been given the means to.
 *
 * The business key and the webhook secret, or nothing (the business id is
 * optional: hosted checkout sessions are named by the key). A client missing
 * either fails at the moment a customer clicks Buy, which is the worst possible time to discover
 * a missing environment variable; refusing to construct it means `/billing`
 * reports honestly that it cannot take payments, and the checkout button is
 * never offered in the first place.
 */
const coinpay =
  process.env.COINPAY_API_KEY && process.env.COINPAY_WEBHOOK_SECRET
    ? new CoinPayClient({
        apiKey: process.env.COINPAY_API_KEY,
        webhookSecret: process.env.COINPAY_WEBHOOK_SECRET,
        ...(process.env.COINPAY_BUSINESS_ID ? { businessId: process.env.COINPAY_BUSINESS_ID } : {}),
        ...(process.env.COINPAY_BASE_URL ? { baseUrl: process.env.COINPAY_BASE_URL } : {}),
        ...(process.env.COINPAY_PROPERTY ? { property: process.env.COINPAY_PROPERTY } : {}),
      })
    : undefined;

if (!coinpay) {
  console.log('CoinPayPortal credentials absent: credit packs are not for sale on this deployment');
}

// Where CoinPayPortal should send webhooks. The API and the PWA share a
// hostname in production, so this is the same origin the browser uses.
const apiUrl = process.env.API_URL ?? appUrl;

/** Whose connected mailbox sends member notifications (intro matches and requests). */
const systemMailWorkspaceId = process.env.SYSTEM_MAIL_WORKSPACE_ID?.trim() || undefined;

/** Lets an owner opt into workspace keys that unlock themselves (migration 0090). */
const unattendedKey = process.env.OG_UNATTENDED_KEY?.trim() || undefined;

// The X app accounts are connected through, over OAuth 2.1. The callback is
// registered on the X app as exactly this URL, so it is derived from the one
// origin the API is served on rather than configured separately.
const xOAuth =
  process.env.X_CLIENT_ID && process.env.X_CLIENT_SECRET && apiUrl
    ? {
        clientId: process.env.X_CLIENT_ID,
        clientSecret: process.env.X_CLIENT_SECRET,
        redirectUri: `${apiUrl.replace(/\/$/, '')}/api/v1/x/oauth/callback`,
      }
    : undefined;

if (!xOAuth) console.log('X_CLIENT_ID/X_CLIENT_SECRET unset: X cards stay hand-offs');

// Sign in with CoinPay. The callback is registered on CoinPay as exactly this
// URL, so it is derived from the one origin the API is served on.
const coinpaySignIn =
  process.env.COINPAY_OAUTH_CLIENT_ID && process.env.COINPAY_OAUTH_CLIENT_SECRET && apiUrl
    ? {
        clientId: process.env.COINPAY_OAUTH_CLIENT_ID,
        clientSecret: process.env.COINPAY_OAUTH_CLIENT_SECRET,
        redirectUri: `${apiUrl.replace(/\/$/, '')}/api/v1/coinpay/oauth/callback`,
      }
    : undefined;

if (!coinpaySignIn) console.log('COINPAY_OAUTH_CLIENT_ID/SECRET unset: no Sign in with CoinPay');

// ---------------------------------------------------------------------- api
// Credit codes and invites: the house packages over a raw handle on the same
// database (their SQL is already Postgres; see packages/db/src/raw.ts).
const codes = codeServicesFor(openRawHandle(), codeOptionsFromEnv(process.env));

const api = createApp({
  codes,
  ...(systemMailWorkspaceId ? { systemMailWorkspaceId } : {}),
  ...(unattendedKey ? { unattendedKey } : {}),
  ...(xOAuth ? { xOAuth } : {}),
  ...(coinpaySignIn ? { coinpaySignIn } : {}),
  db,
  ...(coinpay ? { coinpay } : {}),
  ...(apiUrl ? { apiUrl } : {}),
  ...(model ? { model } : {}),
  ...(interactiveModel ? { interactiveModel } : {}),
  ...(mailer ? { mailer } : {}),
  encryptionKey,
  ...(webhookKey ? { webhookKey } : {}),
  ...(appUrl ? { appUrl } : {}),
  ...(jobSearcher ? { jobSearcher } : {}),
  ...(workflowSearcher ? { workflowSearcher } : {}),
  ...(process.env.GITHUB_TOKEN ? { githubToken: process.env.GITHUB_TOKEN } : {}),
  ...(leadSearcher ? { leadSearcher } : {}),
  leadEnrichment,
  ...(chovy ? { chovy } : {}),
  ...(process.env.API_TOKEN ? { serviceToken: process.env.API_TOKEN } : {}),
  // A person editing their own OpenProfile.md carries an OpenAccess bearer
  // rather than a session here.
  verifyBearer: verifyOpenAccessBearer,
  // Cookies must not be Secure over plain HTTP, or local development can
  // never hold a session.
  secureCookies: ENVIRONMENT === 'production',
  version: process.env.APP_VERSION ?? packageVersion(),
  ...(commitHash ? { commitHash } : {}),
});

// ---------------------------------------------------------------------- web
// `next start` is skipped in development: `bun run dev` serves the PWA itself.
const webEntry = `${import.meta.dir}/../../web/server.js`;
const hasBuiltWeb = await Bun.file(webEntry).exists();

let web: Bun.Subprocess | undefined;

if (hasBuiltWeb) {
  web = Bun.spawn(['bun', webEntry], {
    env: {
      ...process.env,
      // The child's own listener.
      PORT: String(WEB_PORT),
      HOSTNAME: '127.0.0.1',
      // Where the child should call the API. Must be set explicitly: the
      // child's PORT is its own, so deriving the API address from PORT makes
      // the PWA call itself and get Next's 404 instead of the API.
      INTERNAL_API_URL: `http://127.0.0.1:${PORT}`,
    },
    stdout: 'inherit',
    stderr: 'inherit',
    onExit(_proc, code) {
      // The PWA dying is not recoverable from here, and a half-serving
      // container is worse than one Railway will restart.
      console.error(`web child exited with code ${code}; shutting down`);
      void shutdown('web-exit');
    },
  });
  console.log(`web child started on 127.0.0.1:${WEB_PORT}`);
} else {
  console.warn(`no built PWA at ${webEntry}; serving API only`);
}

/** Forwards a request to the Next child, preserving method, headers and body. */
async function proxyToWeb(request: Request): Promise<Response> {
  if (!web) {
    return new Response('the web application is not built in this image', { status: 503 });
  }

  const incoming = new URL(request.url);
  const target = new URL(incoming.pathname + incoming.search, `http://127.0.0.1:${WEB_PORT}`);

  // Ask the child for identity encoding. `fetch` transparently decompresses
  // what it receives, so a forwarded `content-encoding: gzip` would describe a
  // body that is no longer compressed — the client then fails to decode it and
  // renders nothing. Not requesting compression over loopback avoids the
  // mismatch entirely and costs nothing.
  const headers = new Headers(request.headers);
  headers.set('accept-encoding', 'identity');

  let response: Response;
  try {
    response = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
      // Streaming bodies require this; without it Bun buffers and rejects.
      ...(request.body ? { duplex: 'half' } : {}),
    } as RequestInit);
  } catch (error) {
    console.error('web proxy failed', error);
    return new Response('the web application is not responding', { status: 502 });
  }

  // Strip hop-by-hop and body-framing headers. Whatever the child said about
  // length or encoding describes its own wire format, not the one this
  // response will be sent with.
  const outbound = new Headers(response.headers);
  outbound.delete('content-encoding');
  outbound.delete('content-length');
  outbound.delete('transfer-encoding');
  outbound.delete('connection');

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: outbound,
  });
}

// ------------------------------------------------------------------- server
const server = Bun.serve({
  port: PORT,
  idleTimeout: 60,
  async fetch(request) {
    const { pathname } = new URL(request.url);

    if (routesToApi(pathname)) return api.fetch(request);
    return proxyToWeb(request);
  },
});

console.log(`outreachgraph listening on :${PORT} (${ENVIRONMENT})`);

// ------------------------------------------------------------------- daemon
let running = true;
let inFlight: Promise<void> = Promise.resolve();

/**
 * Runs one queued job.
 *
 * Dispatch is explicit rather than a lookup table so an unhandled kind is a
 * loud failure with the kind in the message, not a job that quietly reports
 * success. A throw here is how the queue is told to retry or, once attempts
 * run out, to keep the row as `failed` with the reason attached.
 */
/** The site crawler, sharing the composer's key for its extraction fallback. */
const site = new SiteProvider(model ? { model } : {});

/**
 * Providers the fan-out may consult once a candidate exists.
 *
 * Bluesky only, for now, and deliberately: its AppView needs no key and no
 * contract, so it can run here without a commercial decision attached. X and
 * the enrichment vendors both do, and shipping an adapter that cannot be
 * exercised would be code pretending to be a feature.
 */
const fanOutProviders = [new BlueskyProvider()];

/**
 * Fetches one company URL and runs everyone it names.
 *
 * A page that names nobody is a completed job, not a failed one. Homepages
 * frequently describe a company without naming a single person, and retrying
 * that four more times would spend the crawl budget re-reading a page whose
 * answer will not change.
 */
async function crawlSite(job: QueuedJob): Promise<void> {
  const result = await runCrawlJob(
    {
      db,
      site,
      providers: fanOutProviders,
      ...(model ? { model } : {}),
      // Tells the policy engine email is a channel this deployment can
      // actually send through. Without it `email/send_email` evaluates to
      // `manual_only` and no email recommendation is ever produced.
      //
      // A workspace with its own connected mailbox is covered by the
      // `integration_accounts` check inside the pipeline, so this only has to
      // account for the platform sender.
      emailSendingEnabled: mailer !== undefined,
    },
    job,
  );

  if (result.outcome !== 'ok') {
    console.log(`crawl ${result.url}: ${result.outcome}`);
    return;
  }

  console.log(
    `crawl ${result.url}: ${result.companyName ?? 'unnamed company'},` +
      ` ${result.peopleQueued} people (${result.usedSignals.join(', ') || 'no signals'})`,
  );
}

/**
 * Expands one keyword into companies and queues a crawl for each.
 *
 * Throws when the model is unavailable rather than completing quietly: a
 * campaign that reports success and produces nothing is the exact failure this
 * whole path exists to remove, and the backoff will retry once a key works.
 */
async function discoverDomains(job: QueuedJob): Promise<void> {
  const result = await runDiscoveryJob({ db, ...(model ? { model } : {}) }, job);

  console.log(
    `discover "${result.keyword}": ${result.found} companies, ${result.queued} queued` +
      `${result.campaignName ? ` (${result.campaignName})` : ''}`,
  );
}

/** nichedb.dev's open collections, read since a cursor, become crawls; needs no model. */
async function discoverNichedb(job: QueuedJob): Promise<void> {
  const result = await runNichedbDiscoveryJob({ db }, job);
  console.log(
    `discover nichedb for ${result.campaignId}: read ${result.read}, ${result.candidates} sites, queued ${result.queued}` +
      `${result.rescheduled ? ', next run queued' : ''}`,
  );
}

/**
 * Reads one of the workspace's own sites into a product and starts its search.
 *
 * Throws on anything a retry could fix, like discovery does; a site that
 * refuses the crawler completes with the reason logged.
 */
async function bootstrapProduct(job: QueuedJob): Promise<void> {
  const result = await runBootstrapProductJob({ db, site, ...(model ? { model } : {}) }, job);
  console.log(
    `bootstrap ${result.domain}: ${result.outcome}` +
      (result.market ? ` — looking for ${result.market}` : '') +
      (result.detail ? ` (${result.detail})` : ''),
  );
}

async function runJob(job: QueuedJob): Promise<void> {
  switch (job.kind) {
    case 'crawl_site':
      await crawlSite(job);
      return;
    case 'discover_domains':
      await discoverDomains(job);
      return;
    case 'discover_nichedb':
      await discoverNichedb(job);
      return;
    case 'bootstrap_product':
      await bootstrapProduct(job);
      return;
    case 'seo_audit': {
      // Normally drained by the site-audit runner, never here; kept so a job
      // claimed by any path still does the right thing.
      if (!seoAuditor) throw new Error('seo_audit needs SEORANK_API_KEY');
      await runSiteAuditJob(db, seoAuditor, job);
      return;
    }
    case 'resolve_job_post': {
      const { jobPostId } = job.payload as { jobPostId?: string };
      if (!jobPostId) throw new Error('resolve_job_post needs jobPostId');
      const result = await resolveJobPost(
        { db, searcher: jobSearcher },
        job.workspaceId,
        jobPostId,
      );
      console.log(
        `job post ${jobPostId}: ${result.post.company ?? 'unknown company'}, ` +
          `${result.contacts} contact(s)${result.promoted ? `, promoted ${result.promoted}` : ''}`,
      );
      return;
    }
    case 'rescore_prospect': {
      const { campaignId, personId } = job.payload as { campaignId?: string; personId?: string };
      if (!campaignId || !personId)
        throw new Error('rescore_prospect needs campaignId and personId');
      await rescoreProspect(db, campaignId, personId);
      return;
    }
    case 'regenerate_recommendations': {
      const { campaignId, limit } = job.payload as { campaignId?: string; limit?: number };
      if (!campaignId) throw new Error('regenerate_recommendations needs campaignId');

      const result = await regenerateRecommendations({
        db,
        workspaceId: job.workspaceId,
        campaignId,
        ...(typeof limit === 'number' ? { limit } : {}),
        providers: fanOutProviders,
        ...(model ? { model } : {}),
        emailSendingEnabled: mailer !== undefined,
      });

      console.log(
        `regenerate ${campaignId}: ${result.replaced} replaced,` +
          ` ${result.unchanged} unchanged of ${result.considered}`,
      );
      return;
    }
    case 'process_deletion': {
      const { deletionJobId } = job.payload as { deletionJobId?: string };
      if (!deletionJobId) throw new Error('process_deletion needs deletionJobId');
      await processDeletion(db, deletionJobId);
      return;
    }
    case 'openprofile': {
      const result = await runOpenProfileJob({ db }, job);
      console.log(
        `openprofile ${result.personId}: ${result.outcome}` +
          (result.outcome === 'ok' || result.outcome === 'published'
            ? `, ${result.accounts} accounts, ${result.identities} new identit${result.identities === 1 ? 'y' : 'ies'}` +
              (result.corroborated ? ', corroborated by rel=me' : '') +
              (result.recommendationId ? `, card ${result.recommendationId}` : ', no card yet')
            : result.detail
              ? ` (${result.detail})`
              : ''),
      );
      return;
    }
    case 'deliver_social': {
      const result = await runSocialDelivery(
        {
          db,
          ...(encryptionKey ? { encryptionKey } : {}),
          ...(xOAuth ? { xOAuth } : {}),
        },
        job,
      );
      console.log(
        `deliver_social ${String(job.payload.network)} ${String(job.payload.actionId)}: ` +
          (result.sent ? `sent ${result.url ?? ''}` : `not sent (${result.reason ?? 'unknown'})`),
      );
      return;
    }
    case 'deliver_email': {
      const result = await runEmailDelivery(
        {
          db,
          ...(encryptionKey ? { encryptionKey } : {}),
          ...(mailer ? { mailer } : {}),
          ...(appUrl ? { appUrl } : {}),
        },
        job,
      );
      console.log(
        `deliver_email ${String(job.payload.actionId)}: ` +
          (result.sent ? `sent to ${result.to ?? ''}` : `not sent (${result.reason ?? 'unknown'})`),
      );
      return;
    }
    case 'enrich_contact': {
      const { personId } = job.payload as { personId?: string };
      if (!personId) throw new Error('enrich_contact needs personId');

      const result = await enrichContact(db, { workspaceId: job.workspaceId, personId });

      // A miss is the majority answer and must not read as a failure: most
      // addresses have no published profile, and logging seventeen thousand
      // "failed" lines would bury the ones that actually broke.
      if (result.found) {
        console.log(
          `enriched ${personId}: ${result.identities} identit${result.identities === 1 ? 'y' : 'ies'}`,
        );
      }
      return;
    }
    case 'find_email': {
      const { personId } = job.payload as { personId?: string };
      if (!personId) throw new Error('find_email needs personId');

      const result = await findEmail(
        {
          db,
          ...(smtpProber && !smtpProber.blocked() ? { smtp: smtpProber } : {}),
          emailSendingEnabled: mailer !== undefined,
          finders: emailFinders,
        },
        { workspaceId: job.workspaceId, personId },
      );

      // Every outcome is logged: there are dozens of these, not thousands, and
      // the SMTP column is how anyone learns whether port 25 is open here.
      console.log(
        `find_email ${personId}: ${result.outcome}` +
          (result.domain ? ` at ${result.domain}` : '') +
          (result.address ? `, ${result.address} (${result.confidence})` : '') +
          (result.smtp ? `, smtp ${result.smtp}` : '') +
          (result.via ? ` via ${result.via}` : '') +
          (result.recommendationIds.length > 0
            ? `, re-decided into ${result.recommendationIds.join(', ')}`
            : ''),
      );
      return;
    }
    case 'triage_reply': {
      const { interactionId } = job.payload as { interactionId?: string };
      if (!interactionId) throw new Error('triage_reply needs interactionId');

      // No model is a working state, not a failure: rules still label, a
      // rule-matched stop still suppresses, and the reply still sits in the
      // inbox for a human. Only the drafted answer is missing.
      const result = await triageReply(
        {
          db,
          ...(model ? { model } : {}),
          ...(mailer ? { mailer } : {}),
          ...(encryptionKey ? { encryptionKey } : {}),
          ...(appUrl ? { appUrl } : {}),
        },
        { workspaceId: job.workspaceId, interactionId },
      );

      console.log(
        `triage_reply ${interactionId}: ${result.outcome}` +
          (result.label
            ? ` (${result.label.label} ${Math.round(result.label.confidence * 100)}% by ${result.label.source})`
            : '') +
          (result.recommendationId ? `, card ${result.recommendationId}` : '') +
          ` — ${result.reason}`,
      );
      return;
    }
    case 'deliver_webhook': {
      // Jobs queued before the move to @profullstack/webhooks. Their delivery
      // rows were handed to the hub by migration 0079, which sends them; the
      // job itself has nothing left to do.
      console.log(`deliver_webhook ${String(job.payload.deliveryId)}: handed to the webhook hub`);
      return;
    }
    case 'sync_crm': {
      const result = await runCrmSync({ db, encryptionKey }, job);
      console.log(
        `sync_crm ${String(job.payload.provider)}: ${result.outcome}` +
          (result.contactId
            ? ` contact ${result.contactId}${result.created ? ' (new)' : ''}`
            : '') +
          (result.error ? ` ${result.error}` : ''),
      );
      return;
    }
    default:
      throw new Error(`no handler for job kind ${job.kind}`);
  }
}

async function tick(): Promise<void> {
  // Opted-in workspaces unlock themselves after a deploy, restart or TTL
  // expiry, before anything below needs their credentials.
  try {
    const rearmed = await rearmUnattendedKeys(db, encryptionKey, unattendedKey);
    if (rearmed.unlocked.length > 0) {
      console.log(`keys: unattended unlock of ${rearmed.unlocked.join(', ')}`);
    }
  } catch (error) {
    console.error('unattended unlock failed', error);
  }

  const workspaces = await queryAll<{ id: string }>(
    db,
    `SELECT id FROM workspaces WHERE status = 'active'`,
  );

  for (const workspace of workspaces) {
    const expired = await expireSignals(db, workspace.id);
    const count = Number(expired.detail.expired ?? 0);
    if (count > 0) console.log(`expired ${count} signals in ${workspace.id}`);
  }

  const pending = await queryAll<{ id: string }>(
    db,
    `SELECT id FROM deletion_jobs WHERE status = 'pending' ORDER BY created_at LIMIT 50`,
  );

  for (const job of pending) {
    const result = await processDeletion(db, job.id);
    console.log(`deletion job ${job.id}: ${result.ok ? 'completed' : 'failed'}`);
  }

  const pruned = await pruneSessions(db);
  if (pruned > 0) console.log(`pruned ${pruned} expired sessions`);

  // Spent and expired reset tokens are dead weight, and a hashed one is still
  // a row tying an address to a moment someone lost their password.
  const prunedResets = await prunePasswordResetTokens(db);
  if (prunedResets > 0) console.log(`pruned ${prunedResets} password reset tokens`);

  // The CRM learns from outreach: sends, replies, bounces and suppressions
  // become deals and timeline entries (PRD §39). Idempotent; a backlog drains
  // 2,000 interactions per workspace per tick.
  try {
    for (const workspaceId of await workspacesNeedingCrmSync(db)) {
      const synced = await syncCrmFromOutreach(db, workspaceId);
      if (synced.interactions > 0 || synced.suppressions > 0 || synced.linked > 0) {
        console.log(
          `crm sync ${workspaceId}: ${synced.interactions} interaction(s), ` +
            `${synced.dealsCreated} new deal(s), ${synced.suppressions} suppression(s), ` +
            `${synced.linked} linked`,
        );
      }
    }
  } catch (error) {
    console.error('crm sync failed', error);
  }

  // Boardy-style intros run themselves: every member gets a drafted card (kept
  // off until they click), and a weekly match email when there is a fit.
  try {
    const drafted = await draftIntroCards(db);
    if (drafted > 0) console.log(`intros: drafted ${drafted} card(s)`);
    const digests = await sendIntroDigests(db, {
      ...(mailer ? { mailer } : {}),
      ...(appUrl ? { appUrl } : {}),
      encryptionKey,
      ...(systemMailWorkspaceId ? { systemWorkspaceId: systemMailWorkspaceId } : {}),
    });
    if (digests > 0) console.log(`intros: mailed ${digests} match digest(s)`);
  } catch (error) {
    console.error('intro drafts/digests failed', error);
  }

  // CRM reminders that fell due, and booked PairUX calls starting within the
  // hour: each mailed once (PRD §39). A failure here must not stop the tick.
  try {
    const crmMail = await sendDueCrmMail(db, {
      ...(mailer ? { mailer } : {}),
      encryptionKey,
      ...(appUrl ? { appUrl } : {}),
    });
    if (crmMail.reminders > 0 || crmMail.bookings > 0) {
      console.log(
        `crm: mailed ${crmMail.reminders} reminder(s), ${crmMail.bookings} call(s) starting soon`,
      );
    }
  } catch (error) {
    console.error('crm reminder mail failed', error);
  }

  // Progress rows accumulate at roughly one per prospect per stage. Nothing
  // reads a fortnight-old one, and the audit log they would otherwise bloat is
  // a separate table precisely so this can be aggressive.
  const prunedEvents = await pruneWorkflowEvents(db);
  if (prunedEvents > 0) console.log(`pruned ${prunedEvents} workflow events`);

  // Cards that reach nobody are cleared before the queue drains, so the crawls
  // they enqueue run on this tick rather than waiting for the next one.
  for (const workspaceId of await workspacesWithInternalBacklog(db)) {
    const cleared = await autoApproveInternal(db, { workspaceId });

    if (cleared.approved > 0 || cleared.cooledDown > 0) {
      console.log(
        `auto-approved ${cleared.approved} internal card(s) in ${workspaceId}` +
          `${cleared.queuedCrawls > 0 ? `, queued ${cleared.queuedCrawls} crawl(s)` : ''}` +
          `${cleared.cooledDown > 0 ? `, ${cleared.cooledDown} already researched today` : ''}` +
          `${cleared.refused > 0 ? `, ${cleared.refused} refused by policy` : ''}`,
      );
    }
  }

  // Imported contacts are looked up from a derived set rather than a queue —
  // seventeen thousand job rows written inside one request is what made
  // finishing an import never return. Concurrent inside the sweep, because the
  // work is a network round trip and nothing else.
  for (const workspaceId of await workspacesAwaitingEnrichment(db)) {
    const swept = await sweepContactEnrichment(db, { workspaceId });

    if (swept.looked > 0) {
      console.log(
        `enrichment: looked up ${swept.looked} in ${workspaceId}, ` +
          `${swept.pagesQueued} page(s) queued, ${swept.noPresence} point nowhere, ` +
          `${swept.found} had a profile, ${swept.identities} identities, ` +
          `${swept.remaining} left`,
      );
    }
  }

  // Cold email cards without a deliverable buyer address are archived, and a
  // personal-address search is queued. The campaign membership remains, so a
  // later monthly search can make a fresh card if the company publishes one.
  for (const workspaceId of await workspacesWithUnsendableEmailRecommendations(db)) {
    try {
      const archived = await archiveUnsendableEmailRecommendations(db, { workspaceId });
      if (archived.archived > 0 || archived.searchesQueued > 0) {
        console.log(
          `email approvals: archived ${archived.archived} unsendable card(s), ` +
            `queued ${archived.searchesQueued} address search(es) in ${workspaceId}`,
        );
      }
    } catch (error) {
      console.error(`email approval cleanup failed for ${workspaceId}`, error);
    }
  }

  // Search active campaign members who have no personal address, not only
  // people with a pending card. Misses become due again after 30 days.
  for (const workspaceId of await workspacesAwaitingEmailSearch(db)) {
    try {
      const swept = await sweepFindEmail(db, { workspaceId });
      if (swept.queued > 0) {
        console.log(`find_email: queued ${swept.queued} search(es) in ${workspaceId}`);
      }
    } catch (error) {
      console.error(`find_email sweep failed for ${workspaceId}`, error);
    }
  }

  // Each campaign's source URL, read every few hours: new feed items or a
  // changed page become drafted hand-off cards. A few campaigns per tick,
  // capped per campaign and per workspace a day inside the function.
  if (model) {
    try {
      for (const result of await runCampaignSources({ db, model })) {
        if (result.drafted > 0 || result.error) {
          console.log(
            `campaign source ${result.campaignId}: ${result.mode}, ${result.newItems} new, ` +
              `${result.drafted} drafted${result.error ? `, ${result.error}` : ''}`,
          );
        }
      }
    } catch (error) {
      console.error('campaign sources failed', error);
    }
  }

  // Custom workflows: scheduled slots that have come, replies that start an
  // event workflow, and retries that are due. Each slot is claimed before it
  // runs, so an overrunning tick cannot start it twice; nothing here sends —
  // the steps feed the queue the send sweep below drains under policy. Beside
  // the tick, one sweep at a time: a run can take minutes.
  if (!workflowsRunning) {
    workflowsRunning = true;
    void (async () => {
      try {
        for (const result of await runDueWorkflows(db, {
          ...(model ? { model } : {}),
          ...(workflowSearcher ? { searcher: workflowSearcher } : {}),
          emailSendingEnabled: mailer !== undefined,
          launches: { githubToken: process.env.GITHUB_TOKEN },
          vault: encryptionKey,
        })) {
          console.log(
            `workflow ${result.workflowId}: ${result.trigger} run ${result.runId} ${result.status}`,
          );
        }
      } catch (error) {
        console.error('workflows failed', error);
      }
    })().finally(() => {
      workflowsRunning = false;
    });
  }

  // A face for the people about to be written to. Bounded per tick and per
  // day inside the sweep; this loop only decides who is looked at.
  if (photoFinder) {
    for (const workspaceId of await workspacesAwaitingPhotos(db)) {
      try {
        const swept = await sweepProfilePhotos(
          { db, finder: photoFinder, dailyCap: photoLookupsPerDay },
          { workspaceId },
        );

        if (swept.looked > 0) {
          console.log(
            `photos: looked up ${swept.looked} in ${workspaceId}, ${swept.found} found, ` +
              `${swept.profiles} LinkedIn profile(s) recorded, ${swept.remainingToday} left today`,
          );
        }
      } catch (error) {
        console.error(`photo sweep failed for ${workspaceId}`, error);
      }
    }
  }

  // Known companies re-read, stalest first, a few an hour.
  if (Date.now() - lastCompanyRefreshAt >= 3_600_000) {
    lastCompanyRefreshAt = Date.now();
    try {
      const refreshed = await refreshStaleCompanies(db, {
        limit: Math.ceil(COMPANY_REFRESH_PER_DAY / 24),
        staleDays: COMPANY_REFRESH_STALE_DAYS,
      });
      if (refreshed.queued > 0 || refreshed.busyWorkspaces > 0) {
        console.log(
          `company refresh: queued ${refreshed.queued} re-crawl(s) of ${refreshed.considered} stale` +
            `${refreshed.busyWorkspaces ? `, ${refreshed.busyWorkspaces} busy workspace(s) skipped` : ''}`,
        );
      }
    } catch (error) {
      console.error('company refresh failed', error);
    }
  }

  // Campaigns whose seed has not been read in a week are asked again. This is
  // the only thing that puts work back into an idle queue: once the first crop
  // of research cards is cleared, nothing else ever asks the seed for more.
  for (const workspace of workspaces) {
    try {
      const reseeded = await reseedIdleCampaigns(db, { workspaceId: workspace.id });
      if (reseeded.queued > 0) {
        console.log(`reseeded ${reseeded.queued} idle campaign(s) in ${workspace.id}`);
      }
    } catch (error) {
      console.error(`reseed failed for ${workspace.id}`, error);
    }
  }

  // The queue drains before the send sweep, so anything discovered this tick
  // can go out on the same tick rather than waiting for the next one.
  // Site audits and address searches have their own runners (below the
  // loop), so thousands of them can never stand in front of a crawl or a send
  // in this serial drain, and a crawl backlog never starves the searches.
  const drained = await drainQueue(db, runJob, {
    isOutage: isBudgetExhausted,
    excludeKinds: ['seo_audit', 'find_email'],
  });
  if (drained.processed > 0 || drained.reclaimed > 0) {
    console.log(
      `jobs: ${drained.succeeded} done, ${drained.retried} retrying, ` +
        `${drained.dead} failed, ${drained.deferred} deferred, ` +
        `${drained.reclaimed} reclaimed`,
    );
  }

  // Said plainly and every tick it happens, because the previous version of
  // this outage was silent: the queue drained itself to death against providers
  // that had no budget left, and the only trace was a 400 in `jobs.last_error`
  // that read like a bug in the crawler.
  if (drained.deferred > 0) {
    console.log(
      'jobs: every model provider is refusing work, so the queue is holding ' +
        'rather than spending attempts — it resumes on its own once they answer',
    );
  }

  // A job that has run out of attempts is the one queue outcome a user needs
  // told about: it means a piece of their campaign stopped for good, and until
  // now that fact lived only in `jobs.last_error`.
  if (drained.dead > 0) {
    for (const workspace of workspaces) {
      const dead = await queryAll<{ kind: string; last_error: string | null }>(
        db,
        `SELECT kind, last_error FROM jobs
          WHERE workspace_id = ? AND status = 'failed' AND finished_at >= ?
          ORDER BY finished_at DESC LIMIT 5`,
        [workspace.id, new Date(Date.now() - TICK_MS * 2).toISOString()],
      );

      for (const job of dead) {
        await emitEvent(db, {
          workspaceId: workspace.id,
          phase: 'system',
          level: 'error',
          message: `A ${job.kind.replace(/_/g, ' ')} job gave up: ${(job.last_error ?? 'no reason recorded').slice(0, 200)}`,
          detail: { kind: job.kind },
        });
      }
    }
  }

  // ------------------------------------------------------------- listening
  //
  // Public feeds, searched for each campaign's own keywords. This is the only
  // intake that does not start from a company: it finds the person from what
  // they said, which is the only way to reach buyers who have no engineering
  // blog and no GitHub profile.
  //
  // `listeningCampaigns` returns only campaigns that chose somewhere to
  // listen, so a workspace that never enabled it costs one query per tick.
  for (const workspace of workspaces) {
    try {
      for (const campaign of await listeningCampaigns(db, workspace.id)) {
        const heard = await runListening(
          { db, resolveSources: buildListeningSources },
          { workspaceId: workspace.id, campaignId: campaign.id },
        );

        if (heard.kept > 0) {
          console.log(
            `listening ${campaign.name}: ${heard.kept} new from ${heard.found} posts ` +
              `(${heard.peopleCreated} new people)`,
          );
        }

        // A source that could not be reached is reported rather than
        // swallowed: "found nothing" and "could not look" are different
        // problems, and only one of them is worth investigating.
        for (const failure of heard.failures) {
          console.log(`listening ${campaign.name}: ${failure.slug} — ${failure.reason}`);
        }
      }
    } catch (error) {
      console.error(`listening failed for ${workspace.id}`, error);
    }
  }

  // -------------------------------------------------------------- audience
  //
  // The workspace's own followers, likers, reposters and repliers. Unlike
  // listening, which searches public feeds for strangers, this reads the
  // audience an account already has: people who engaged with it in public,
  // which is both the cheapest grounded claim the product can make and the
  // fastest-decaying one. Each watch has its own interval, so a workspace
  // watching one Bluesky handle costs one query per tick and nothing else.
  // A name, a title and a LinkedIn for leads that arrived as a bare address.
  // A search takes 10-45 s, so the sweep runs beside the tick rather than
  // inside it, one run at a time, each bounded by its own caps.
  if (!leadEnrichmentRunning) {
    const waiting = await workspacesAwaitingLeadEnrichment(db);
    if (waiting.length) {
      leadEnrichmentRunning = true;
      void (async () => {
        for (const workspaceId of waiting) {
          try {
            const r = await enrichLeads(leadEnrichment, { workspaceId, maxSearches: 40 });
            if (r.looked > 0) {
              console.log(
                `lead enrichment: ${workspaceId} looked at ${r.looked}, +${r.names} names, ` +
                  `+${r.titles} titles, +${r.profiles} profiles, +${r.companies} company pages, ` +
                  `${r.pdlMatches} PDL matches, ${r.searches} searches (${r.cached} cached)` +
                  `${r.stopped ? `; stopped: ${r.stopped}` : ''}`,
              );
            }
          } catch (error) {
            console.error(`lead enrichment failed for ${workspaceId}`, error);
          }
        }
      })().finally(() => {
        leadEnrichmentRunning = false;
      });
    }
  }

  // The Idea Generator: what people keep asking for on Reddit. A scan paces the
  // public archive at ~2.5s a request, so it runs beside the tick rather than
  // inside it, one at a time.
  if (!ideaScanRunning) {
    const due = await workspacesDueForIdeaScan(db);
    if (due.length) {
      ideaScanRunning = true;
      void (async () => {
        for (const workspaceId of due) {
          try {
            const r = await scanIdeas({ db, ...(model ? { model } : {}) }, { workspaceId });
            console.log(
              `ideas: ${workspaceId} read ${r.read}, found ${r.found}, rejected ${r.rejected}, flagged ${r.flagged.length}${r.judged ? '' : ' (not judged)'}`,
            );
          } catch (error) {
            console.error(`idea scan failed for ${workspaceId}`, error);
          }
        }
      })().finally(() => {
        ideaScanRunning = false;
      });
    }
  }

  // Content Radar: a few due product scans a sweep (five public sources plus
  // followed accounts, paced inside the reader), then each workspace's daily
  // drafts from the best references. Beside the tick, one sweep at a time.
  if (contentRadarOn && !contentRadarRunning) {
    contentRadarRunning = true;
    void (async () => {
      try {
        const r = await runContentRadar({ db, ...(model ? { model } : {}) });
        for (const scan of r.scans) {
          console.log(
            `content radar: ${scan.offeringId} read ${scan.read}, stored ${scan.stored}, judged ${scan.judged}` +
              `${scan.failures.length ? `; failed: ${scan.failures.map((f) => f.source).join(', ')}` : ''}`,
          );
        }
        for (const d of r.drafted) {
          console.log(`content radar: drafted ${d.referenceId} for ${d.offeringId}`);
        }
      } catch (error) {
        console.error('content radar sweep failed', error);
      }
    })().finally(() => {
      contentRadarRunning = false;
    });
  }

  // Buyer leads: each due monitor searches Reddit (archive), Hacker News and
  // Bluesky for its brand's keywords and scores what it finds. Sources are
  // paced inside each adapter and monitors run one after another, so a dozen
  // monitors are a trickle rather than a burst. The digest goes out after the
  // scans, once a day, only when there are new leads.
  if (!leadScanRunning) {
    const due = await monitorsDueForScan(db);
    const digests = appUrl ? await workspacesWithLeadDigests(db) : [];
    if (due.length || digests.length || model) {
      leadScanRunning = true;
      void (async () => {
        // Autopilot first: products with no monitor get one, and monitors whose
        // keywords cannot match get fresh ones, so nothing waits on a person.
        if (model) {
          try {
            const created = await provisionLeadMonitors({ db, model });
            const tuned = await retuneLeadMonitors({ db, model });
            if (created.length || tuned.length)
              console.log(`leads: autopilot created ${created.length}, retuned ${tuned.length}`);
          } catch (error) {
            console.error('lead autopilot failed', error);
          }
        }
        for (const { workspaceId, monitorId } of due) {
          try {
            const r = await scanLeadMonitor(
              {
                db,
                ...(model ? { model } : {}),
                ...(leadSearcher ? { searcher: leadSearcher } : {}),
                ...(mailer ? { mailer } : {}),
                ...(appUrl ? { appUrl } : {}),
              },
              workspaceId,
              monitorId,
            );
            console.log(
              `leads: ${monitorId} read ${r.read}, stored ${r.stored}, judged ${r.judged}, leads ${r.leads}` +
                `${r.failures.length ? `; failed: ${r.failures.map((f) => `${f.source} (${f.reason})`).join(', ')}` : ''}`,
            );
          } catch (error) {
            console.error(`lead scan failed for ${monitorId}`, error);
          }
        }
        // Every fresh lead over its floor gets a reply drafted; a person posts it.
        if (model) {
          try {
            const drafted = await autoDraftLeadReplies({ db, model });
            if (drafted.length) console.log(`leads: autopilot drafted ${drafted.length} replies`);
          } catch (error) {
            console.error('lead auto-draft failed', error);
          }
        }
        for (const workspaceId of digests) {
          try {
            const sent = await sendCommunityLeadDigest(
              { db, ...(mailer ? { mailer } : {}), appUrl: appUrl! },
              workspaceId,
            );
            if (sent > 0) console.log(`leads: digest of ${sent} lead(s) sent for ${workspaceId}`);
          } catch (error) {
            console.error(`lead digest failed for ${workspaceId}`, error);
          }
        }
      })().finally(() => {
        leadScanRunning = false;
      });
    }
  }

  for (const workspaceId of await workspacesWithAudienceWatches(db)) {
    try {
      const swept = await sweepAudienceWatches(
        {
          db,
          resolveReader: (watch) =>
            audienceReaderFor(db, watch, {
              ...(xOAuth ? { oauth: xOAuth } : {}),
              ...(encryptionKey ? { encryptionKey } : {}),
            }),
        },
        { workspaceId },
      );

      if (swept.ran > 0) {
        console.log(
          `audience: read ${swept.ran} watch(es) in ${workspaceId}, ` +
            `${swept.recorded} new engagement(s), ${swept.peopleCreated} new people` +
            `${swept.stopped > 0 ? `, ${swept.stopped} stopped` : ''}`,
        );
      }
    } catch (error) {
      console.error(`audience sweep failed for ${workspaceId}`, error);
    }
  }

  // ------------------------------------------------------------- receiving
  //
  // Replies, read over IMAP. This runs *before* the send sweep on purpose: a
  // reply noticed on this tick has to stop a message that would otherwise go
  // out on the same tick, and reading afterwards would let exactly the send we
  // are trying to prevent slip through every time.
  //
  // Polled on its own, slower clock. The worker tick is a minute; opening an
  // IMAP connection per workspace per minute is a lot of login traffic for a
  // mailbox that gets a handful of replies a day.
  //
  // One poll per mailbox, not per workspace: in a pool, a reply or a bounce
  // lands in whichever mailbox sent the message, and each bounce counts
  // against that mailbox's health.
  for (const { workspaceId, accountId } of await readableMailboxes(db)) {
    const last = lastPolledAt.get(accountId) ?? 0;
    if (Date.now() - last < RECEIVE_POLL_MS) continue;
    lastPolledAt.set(accountId, Date.now());

    // Locked workspace: its replies wait until the owner unlocks.
    if (!encryptionKey.canOpen(workspaceId)) continue;
    try {
      const credentials = await loadImapCredentials(db, workspaceId, encryptionKey, accountId);
      // Undefined covers "no mailbox", "no IMAP host" and "the key changed so
      // the password no longer decrypts". All three mean the same thing here.
      if (!credentials) continue;

      let received: Awaited<ReturnType<typeof receiveReplies>>;
      try {
        received = await receiveReplies({
          db,
          workspaceId,
          reader: new ImapReader(credentials),
          senderAccountId: accountId,
        });
      } catch (error) {
        // Kept on the mailbox, not only in the log: the Mailboxes page shows
        // it, so an inbox that will not open stops looking like one nobody
        // answers.
        await recordReplyCheck(
          db,
          accountId,
          error instanceof Error ? error.message : String(error),
        ).catch(() => undefined);
        throw error;
      }
      await recordReplyCheck(db, accountId);

      if (received.senderStopped) {
        console.log(`replies ${workspaceId}: mailbox ${accountId} stopped for its bounce rate`);
      }

      if (received.recorded > 0) {
        console.log(
          `replies ${workspaceId}: ${received.recorded} recorded, ${received.triageQueued} queued for triage`,
        );
      }
      if (received.automatedRecorded > 0) {
        console.log(
          `replies ${workspaceId}: ${received.automatedRecorded} absence notice(s)/bounce(s) filed to their threads`,
        );
      }

      // Worth a line even at zero: an inbox full of skipped auto-replies and
      // an inbox nobody answers look identical from the outside, and only one
      // of them is a problem.
      const skipped = Object.entries(received.automated);
      if (skipped.length > 0) {
        console.log(
          `replies ${workspaceId}: ignored ${skipped.map(([k, n]) => `${n} ${k}`).join(', ')}`,
        );
      }
    } catch (error) {
      // A mailbox that will not open is this workspace's problem, not the
      // tick's. Sending still has to happen for everyone else.
      console.error(`reading replies failed for ${workspaceId}`, error);
    }
  }

  // ------------------------------------------------------ warm-up network
  //
  // Sends are checked every tick (each mailbox's pacing decides whether one
  // is due); inboxes are swept on the reply poll's slower clock.
  if (encryptionKey) {
    try {
      const sends = await runWarmupSends(db, { encryptionKey });
      if (sends.sent > 0 || sends.failed > 0) {
        console.log(`warm-up: sent ${sends.sent}, failed ${sends.failed}`);
      }
      if (Date.now() - lastWarmupSweepAt >= RECEIVE_POLL_MS) {
        lastWarmupSweepAt = Date.now();
        const inbox = await runWarmupInbox(db, { encryptionKey });
        if (inbox.seen > 0 || inbox.failed > 0) {
          console.log(
            `warm-up: ${inbox.seen} received (${inbox.rescued} from spam), ${inbox.replied} answered, ${inbox.failed} failed`,
          );
        }
      }
    } catch (error) {
      console.error('warm-up network failed', error);
    }
  }

  // ------------------------------------------------ LinkedIn acceptances
  //
  // Whether anyone accepted an invitation the workspace's session sent.
  // LinkedIn notifies nobody but the member, so this looks: each pending
  // invitation once a day, at most one profile per few minutes per workspace,
  // so a hundred pending invitations drain over hours rather than as a burst.
  // Before cadences, so an acceptance seen this tick can open the "if
  // connected" branch of a step that falls due on the same tick.
  if (encryptionKey) {
    for (const workspaceId of await workspacesWithLinkedInSession(db)) {
      try {
        const session = await linkedInSessionForWorkspace(db, workspaceId, encryptionKey);
        if (!session) continue;
        const checked = await checkLinkedInAcceptances({ db, session }, workspaceId);
        if (checked.accepted > 0) {
          console.log(`linkedin ${workspaceId}: ${checked.accepted} invitation(s) accepted`);
        }
        if (checked.error) console.warn(`linkedin ${workspaceId}: ${checked.error}`);
      } catch (error) {
        console.error(`linkedin acceptance check failed for ${workspaceId}`, error);
      }
    }
  }

  // ------------------------------------------------------------- autopilot
  //
  // Sending, alerting and the digest, per workspace. Each is wrapped
  // separately: one workspace with a broken sending domain must not stop the
  // others from being processed, and a failed digest must not prevent the
  // outreach sweep that follows it.
  for (const workspace of workspaces) {
    // A/B tests decide themselves, hourly: a step whose arms each have 50+
    // sends and a leader ahead at 95% (or 200+ each) gets the winning angle
    // as its intent before the cadence runner drafts the next touch.
    if (Date.now() - (lastAbSweepAt.get(workspace.id) ?? 0) >= AB_SWEEP_MS) {
      lastAbSweepAt.set(workspace.id, Date.now());
      try {
        const promoted = await promoteAbWinners(db, workspace.id);
        for (const winner of promoted) {
          console.log(
            `a/b ${workspace.id}: ${winner.cadenceId} step ${winner.step + 1} -> ${winner.winner} (${winner.reason})`,
          );
        }
      } catch (error) {
        console.error(`a/b promotion failed for ${workspace.id}`, error);
      }
    }

    // Gone quiet: one bump at 7 days, hourly, in the recipient's business
    // hours. Sent unattended only where autonomous replies are allowed;
    // otherwise it is a drafted card on the approval queue.
    if (Date.now() - (lastBumpSweepAt.get(workspace.id) ?? 0) >= AB_SWEEP_MS) {
      lastBumpSweepAt.set(workspace.id, Date.now());
      try {
        const bumps = await bumpQuietThreads(
          {
            db,
            ...(model ? { model } : {}),
            ...(mailer ? { mailer } : {}),
            ...(encryptionKey ? { encryptionKey } : {}),
            ...(appUrl ? { appUrl } : {}),
          },
          workspace.id,
        );
        if (bumps.sent > 0 || bumps.carded > 0) {
          console.log(`bumps ${workspace.id}: ${bumps.sent} sent, ${bumps.carded} for approval`);
        }
      } catch (error) {
        console.error(`quiet-thread bumps failed for ${workspace.id}`, error);
      }
    }

    // Deliverability: each active mailbox's domain (and self-hosted server)
    // against the public blocklists, once a day, a few per run. A new
    // listing is an error in the live feed and drops the mailbox's health.
    if (Date.now() - (lastBlacklistSweepAt.get(workspace.id) ?? 0) >= AB_SWEEP_MS) {
      lastBlacklistSweepAt.set(workspace.id, Date.now());
      try {
        const swept = await sweepBlacklists(db, workspace.id);
        if (swept.listed > 0) {
          console.warn(
            `blocklists ${workspace.id}: ${swept.listed} of ${swept.checked} mailbox(es) listed`,
          );
        }
      } catch (error) {
        console.error(`blocklist sweep failed for ${workspace.id}`, error);
      }
    }

    // Signal lists from the news: newly funded companies, new leaders and
    // conference speaker/sponsor pages in each product's market, weekly per
    // product, inside a daily search cap. Needs ValueSERP.
    if (valueSerp && Date.now() - (lastListSourceSweepAt.get(workspace.id) ?? 0) >= AB_SWEEP_MS) {
      lastListSourceSweepAt.set(workspace.id, Date.now());
      try {
        for (const scan of await scanListSources({ db, searcher: valueSerp }, workspace.id)) {
          if (scan.items > 0 || scan.error) {
            console.log(
              `lists ${workspace.id}: ${scan.kind} for ${scan.offeringId}: ${scan.items} new` +
                (scan.error ? ` (${scan.error})` : ''),
            );
          }
        }
      } catch (error) {
        console.error(`list sources failed for ${workspace.id}`, error);
      }
    }

    // The Outreach Planner: this month's plays, launched once per product per
    // month from engagement data. Checked hourly so a play whose segment was
    // empty on the 1st still launches once the data arrives.
    if (Date.now() - (lastPlannerSweepAt.get(workspace.id) ?? 0) >= AB_SWEEP_MS) {
      lastPlannerSweepAt.set(workspace.id, Date.now());
      try {
        for (const play of await runPlanner({ db }, workspace.id)) {
          console.log(
            `planner ${workspace.id}: ${play.playKey} for ${play.offeringId}` +
              (play.campaignId ? ` -> ${play.campaignId}, ${play.people} people` : ''),
          );
        }
      } catch (error) {
        console.error(`planner failed for ${workspace.id}`, error);
      }
    }

    // Cadences run before autopilot, not after. A step that falls due this
    // tick writes a recommendation, and running the sweep first means that
    // card waits a whole cycle before anything looks at it — which for an
    // hourly loop turns "follow up in 3 days" into "follow up in 3 days and
    // an hour", every step, compounding down the plan.
    try {
      const cadence = await runCadences(
        { db, platformEmailEnabled: mailer !== undefined },
        workspace.id,
      );

      if (cadence.considered > 0) {
        console.log(
          `cadences ${workspace.id}: ${cadence.automated} queued, ${cadence.manual} for a human, ` +
            `${cadence.skipped} skipped, ${cadence.completed} finished, ${cadence.stopped} stopped, ` +
            `${cadence.waiting ?? 0} waiting on an invitation`,
        );
      }
    } catch (error) {
      console.error(`cadences failed for ${workspace.id}`, error);
    }

    try {
      // Project ceilings become campaign caps before the sender reads them,
      // so a budget set a minute ago is the budget this tick honours.
      const budgets = await applyProjectBudgets(db, workspace.id);
      if (budgets.changed > 0) {
        console.log(`budgets ${workspace.id}: ${budgets.changed} campaign cap(s) reallocated`);
      }
    } catch (error) {
      console.error(`budget allocation failed for ${workspace.id}`, error);
    }

    try {
      // The customer's own mail server when they have connected one, the
      // platform mailer otherwise. `runAutopilot` resolves which, once per
      // run, and records it on the send — outreach quietly going out under our
      // domain when the customer believes it is going out under theirs is the
      // one outcome worth engineering against.
      const result = await runAutopilot(
        {
          db,
          ...(mailer ? { mailer } : {}),
          ...(encryptionKey ? { encryptionKey } : {}),
          ...(appUrl ? { appUrl } : {}),
          // So a lead whose draft was never written can be rescued rather than
          // reported. Without this the sweep only ever says "no drafted
          // message", once per tick, forever.
          ...(model ? { model } : {}),
          // Verify before sending: MX always, an SMTP RCPT probe while port 25
          // answers. A blocked port degrades to MX-only, never to a hold.
          verifier: smtpProber && !smtpProber.blocked() ? { smtp: smtpProber } : {},
          // Cold mail lands in the recipient's working day, not at 3am.
          businessHours: true,
        },
        workspace.id,
      );

      if (result.locked) {
        if (encryptionKey.firstLockedNotice(workspace.id)) {
          console.warn(
            `autopilot ${workspace.id}: paused, workspace keys locked (unlock to resume)`,
          );
        }
      }

      if (result.sent.length > 0 || result.failed > 0) {
        console.log(
          `autopilot ${workspace.id}: ${result.sent.length} sent, ` +
            `${result.failed} failed, ${result.skipped.length} skipped`,
        );
      }

      // Skips are the most useful log line this loop produces: "no address
      // published" and "still requires human approval" are the two reasons a
      // campaign looks like it is doing nothing, and neither is an error
      // anywhere else.
      for (const skip of result.locked ? [] : result.skipped.slice(0, 5)) {
        console.log(`autopilot skip ${skip.personName}: ${skip.reason}`);
      }
    } catch (error) {
      console.error(`autopilot failed for ${workspace.id}`, error);
    }

    try {
      // Bluesky follows and replies, for workspaces that opted in: one at most
      // per tick, spaced and capped per day inside the function.
      const bluesky = await runBlueskyAutopilot(
        { db, ...(encryptionKey ? { encryptionKey } : {}) },
        workspace.id,
      );
      if (bluesky.acted) {
        console.log(`bluesky autopilot ${workspace.id}: ${bluesky.kind} ${bluesky.url}`);
      }
    } catch (error) {
      console.error(`bluesky autopilot failed for ${workspace.id}`, error);
    }

    if (!appUrl) continue;

    try {
      const alerts = await sendLeadAlerts(
        { db, ...(mailer ? { mailer } : {}), appUrl },
        workspace.id,
      );
      if (alerts > 0) console.log(`sent ${alerts} lead alert(s) for ${workspace.id}`);
    } catch (error) {
      console.error(`lead alerts failed for ${workspace.id}`, error);
    }

    try {
      const digested = await sendDailyDigest(
        { db, ...(mailer ? { mailer } : {}), ...(digestModel ? { digestModel } : {}), appUrl },
        workspace.id,
      );
      if (digested) console.log(`sent the daily digest for ${workspace.id}`);
    } catch (error) {
      console.error(`daily digest failed for ${workspace.id}`, error);
    }
  }
}

async function loop(): Promise<void> {
  while (running) {
    inFlight = tick().catch((error: unknown) => {
      // A bad tick must not kill the container; Railway would restart it into
      // the same failure.
      console.error('worker tick failed', error);
    });
    await inFlight;
    if (!running) break;
    await Bun.sleep(TICK_MS);
  }
}

void loop();

// Lead importers on their own clock, not inside the tick: a tick can spend a
// long time draining crawls (a model outage makes every one slow), and the
// importers call no model and no paid API, so nothing about a busy queue
// should hold them back. One sweep at a time; each due source reads a batch.
async function leadImportLoop(): Promise<void> {
  // Imported rows today's filters would not import (platforms, megacorps,
  // Majestic's top ranks) are retired once per boot, before the first sweep.
  try {
    const r = await retireExcludedImports(db);
    if (r.retired > 0 || r.kept > 0)
      console.log(
        `lead import: retired ${r.retired} of ${r.checked} imported companies ${JSON.stringify(r.byReason)}` +
          `${r.kept ? `, kept ${r.kept} somebody has worked with` : ''}`,
      );
  } catch (error) {
    console.error('lead import retire failed', error);
  }
  while (running) {
    if (!leadImportRunning) {
      leadImportRunning = true;
      try {
        const results = await sweepLeadSources({ db, dailyTotal: leadImportDailyTotal });
        for (const r of results) {
          if (r.skipped) continue;
          if (r.error) console.error(`lead import ${r.source} failed: ${r.error}`);
          else
            console.log(
              `lead import ${r.source}: read ${r.seen}, kept ${r.candidates}, added ${r.added}${r.done ? ' (end of list)' : ''}`,
            );
        }
      } catch (error) {
        console.error('lead import sweep failed', error);
      } finally {
        leadImportRunning = false;
      }
    }
    await Bun.sleep(60_000);
  }
}

if (leadImportsOn) void leadImportLoop();

/**
 * The site-audit runner: hooked `seo_audit` jobs first, then the sweep of the
 * stalest companies, every SEO_AUDIT_ROUND_MS. Its own loop rather than part
 * of the tick, so a long tick never starves it and it never lengthens a tick.
 */
let seoInFlight: Promise<void> = Promise.resolve();
async function seoLoop(): Promise<void> {
  if (!seoAuditor) return;
  while (running) {
    const startedAt = Date.now();
    seoInFlight = runSiteAuditRound(db, seoAuditor, {
      budget: SEO_AUDITS_PER_ROUND,
      concurrency: SEO_AUDIT_CONCURRENCY,
    })
      .then((r) => {
        if (r.jobs + r.swept > 0 || r.held) {
          console.log(
            `site audits: ${r.jobs} job(s), ${r.swept} swept; ${r.ok} ok, ${r.failed} refused, ` +
              `${r.errors} error(s), ${r.skipped} fresh` +
              `${r.held ? '; seo.rank said not now, holding' : ''}`,
          );
        }
      })
      .catch((error: unknown) => console.error('site audit round failed', error));
    await seoInFlight;
    if (!running) break;
    // Paced by the start of each round, so a slow round does not lower the
    // rate below SEO_AUDITS_PER_ROUND a round.
    await Bun.sleep(Math.max(1_000, SEO_AUDIT_ROUND_MS - (Date.now() - startedAt)));
  }
}
void seoLoop();

/**
 * The address-search runner: `find_email` jobs, FIND_EMAIL_PER_ROUND every
 * FIND_EMAIL_ROUND_MS. Its own loop because the main drain is serial and a
 * job-feed run queues hundreds of crawls at once: on 2026-10-26, 275 searches
 * sat behind 427 crawls (about three a minute) while the people they were for
 * waited for an address. Each search is DNS plus a short SMTP conversation
 * with a different domain, so they need no politeness gap from each other.
 */
const FIND_EMAIL_PER_ROUND = Number(process.env.FIND_EMAIL_PER_ROUND ?? 20);
const FIND_EMAIL_ROUND_MS = Number(process.env.FIND_EMAIL_ROUND_MS ?? 30_000);
let findEmailInFlight: Promise<void> = Promise.resolve();
async function findEmailLoop(): Promise<void> {
  while (running) {
    const startedAt = Date.now();
    findEmailInFlight = drainQueue(db, runJob, {
      isOutage: isBudgetExhausted,
      kinds: ['find_email'],
      limit: FIND_EMAIL_PER_ROUND,
    })
      .then((r) => {
        if (r.processed > 0) {
          console.log(
            `address searches: ${r.succeeded} done, ${r.retried} retrying, ${r.dead} failed`,
          );
        }
      })
      .catch((error: unknown) => console.error('address search round failed', error));
    await findEmailInFlight;
    if (!running) break;
    await Bun.sleep(Math.max(1_000, FIND_EMAIL_ROUND_MS - (Date.now() - startedAt)));
  }
}
void findEmailLoop();

// ----------------------------------------------------------------- shutdown
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`${signal} received, draining`);
  running = false;
  webhookHub?.stop();

  // Finish the current tick so a half-processed deletion is not left pending
  // with rows already removed.
  await inFlight;
  await seoInFlight;
  await findEmailInFlight;

  await server.stop(false);
  web?.kill();
  // Waiting jobs stay in Redis; the next process's workers pick them up.
  await emailQueue?.close().catch(() => undefined);
  await emailQueueHandle.close().catch(() => undefined);
  await closeDatabase();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
