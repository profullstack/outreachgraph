/**
 * The public buyer preview: paste a website, see the people already asking
 * for what it sells, before signing up.
 *
 * The same engine a lead monitor runs, without a workspace and without
 * storing anything: the site's own title and description become the brand,
 * the model suggests keywords and subreddits, the free sources (the Reddit
 * archive, Hacker News, Bluesky) are read for the last two weeks, and the
 * model scores the matches for intent. The paid web search never runs here.
 *
 * It is a demo, so it is bounded hard: few subreddits, one archive page each,
 * at most thirty posts judged, and a time budget after which whatever has
 * been read is scored and returned.
 */

import { judgeLeads, suggestMonitor, type LeadBrand, type TextModel } from '@outreachgraph/ai';
import { queryAll, type Client } from '@outreachgraph/db';
import {
  assertPublicUrl,
  BlueskyFeedSource,
  fetchPage,
  HackerNewsSource,
  RedditSource,
  type FeedPost,
  type FeedSource,
  type HostLookup,
} from '@outreachgraph/providers';
import { cleanKeywords, cleanSubreddits, containsKeyword, patternIntent } from './community-leads';

const WINDOW_DAYS = 14;
const MAX_SUBREDDITS = 6;
const MAX_KEYWORDS = 8;
const JUDGE_LIMIT = 30;
// Five posts a call: c0mpute (9B) judges ten in ~19 s, five in ~10 s, run side by side.
const JUDGE_BATCH = 5;
const SHOW_LIMIT = 12;
const SHOW_FLOOR = 50;
// Each stage has a hard budget so a preview always finishes (~4 min worst case;
// c0mpute under load took 71 s for one suggestion). It runs as a polled job.
const PAGE_TIMEOUT_MS = 8_000;
const SUGGEST_BUDGET_MS = 90_000;
const SOURCE_BUDGET_MS = 25_000;
const JUDGE_BUDGET_MS = 120_000;

export interface PreviewConversation {
  readonly source: string;
  /** "r/smallbusiness", "HN", "Bluesky". */
  readonly where: string;
  readonly title: string;
  readonly excerpt: string;
  readonly url: string;
  readonly postedAt: string;
  /** 0-100, scored against the site. */
  readonly fit: number;
  readonly reason?: string | undefined;
}

export interface BuyerPreview {
  readonly site: { readonly url: string; readonly name: string; readonly description?: string };
  readonly keywords: readonly string[];
  readonly subreddits: readonly string[];
  /** Posts read across every source, before matching. */
  readonly read: number;
  readonly conversations: readonly PreviewConversation[];
  /** True when the model scored the posts; false means wording only. */
  readonly judged: boolean;
  readonly generatedAt: string;
}

export class PreviewInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreviewInputError';
  }
}

export interface BuyerPreviewDeps {
  readonly model?: TextModel | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  /** DNS seam for the public-address check. */
  readonly lookup?: HostLookup | undefined;
  /** Test seam: the sources read for a brand. */
  readonly sources?:
    | ((input: { keywords: readonly string[]; subreddits: readonly string[] }) => FeedSource[])
    | undefined;
  readonly now?: Date | undefined;
}

/** `example.com`, `https://www.example.com/pricing` → `https://example.com/`-style URL. */
export function normalizeSiteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new PreviewInputError('enter a website');
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new PreviewInputError('that is not a website address');
  }
  if (!url.hostname.includes('.')) throw new PreviewInputError('that is not a website address');
  url.hash = '';
  url.search = '';
  return url.toString();
}

function decode(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function meta(html: string, name: string): string | undefined {
  const re = new RegExp(
    `<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']|<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${name}["']`,
    'i',
  );
  const match = re.exec(html);
  const value = match?.[1] ?? match?.[2];
  return value ? decode(value) : undefined;
}

/** The brand a page describes: its name and what it says it does. */
export function brandFromHtml(html: string, url: string): LeadBrand {
  const host = new URL(url).hostname.replace(/^www\./, '');
  const siteName = meta(html, 'og:site_name');
  const title = decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '');
  const h1 = decode((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1] ?? '').replace(/<[^>]+>/g, ' '));
  const description = meta(html, 'description') ?? meta(html, 'og:description');
  const name = (siteName || title.split(/\s[|–—·-]\s/)[0] || host).slice(0, 80);
  const what = [title, h1, description].filter(Boolean).join('. ').slice(0, 800);
  return { name, url, ...(what ? { description: what } : {}) };
}

function defaultSources(
  input: { keywords: readonly string[]; subreddits: readonly string[] },
  fetchImpl: typeof fetch | undefined,
): FeedSource[] {
  const sources: FeedSource[] = [
    new HackerNewsSource({ ...(fetchImpl ? { fetchImpl } : {}) }),
    new BlueskyFeedSource({ baseUrl: 'https://api.bsky.app', ...(fetchImpl ? { fetchImpl } : {}) }),
  ];
  if (input.subreddits.length > 0) {
    sources.unshift(
      new RedditSource({
        subreddits: [...input.subreddits],
        archiveFirst: true,
        archivePages: 1,
        archiveGapMs: 2_100,
        timeoutMs: 20_000,
        ...(fetchImpl ? { fetchImpl } : {}),
      }),
    );
  }
  return sources;
}

function withinBudget<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function whereOf(post: FeedPost): string {
  if (post.network === 'reddit') return post.container ?? 'Reddit';
  if (post.network === 'hackernews') return 'Hacker News';
  if (post.network === 'bluesky') return 'Bluesky';
  return post.container ?? post.network;
}

/**
 * Reads a site and returns the public conversations its buyers are having.
 * Stores nothing.
 */
export async function previewBuyerConversations(
  deps: BuyerPreviewDeps,
  rawUrl: string,
): Promise<BuyerPreview> {
  const url = normalizeSiteUrl(rawUrl);
  const at = deps.now ?? new Date();
  const lookup = deps.lookup ? { lookup: deps.lookup } : {};
  await assertPublicUrl(url, lookup).catch((error: Error) => {
    throw new PreviewInputError(error.message);
  });

  // Every hop, redirects included, must stay on the public internet.
  const base = deps.fetchImpl ?? fetch;
  const guarded = (async (input: string | URL | Request, init?: RequestInit) => {
    const target =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    await assertPublicUrl(target, lookup);
    return base(input, init);
  }) as typeof fetch;

  const page = await fetchPage(url, { fetchImpl: guarded, timeoutMs: PAGE_TIMEOUT_MS });
  const brand: LeadBrand =
    page.outcome === 'ok' && page.html
      ? brandFromHtml(page.html, page.finalUrl)
      : { name: new URL(url).hostname.replace(/^www\./, ''), url };

  let keywords: string[] = [];
  let subreddits: string[] = [];
  if (deps.model) {
    const suggestion = await withinBudget(
      suggestMonitor(deps.model, brand).catch(() => undefined),
      SUGGEST_BUDGET_MS,
    );
    keywords = cleanKeywords(suggestion?.keywords ?? []);
    subreddits = cleanSubreddits(suggestion?.subreddits ?? []);
  }
  if (keywords.length === 0) keywords = cleanKeywords([brand.name]);
  // Terms match verbatim, so short ones find posts and long ones rarely do.
  const words = (term: string) => term.split(/\s+/).length;
  keywords = keywords
    .filter((term) => words(term) <= 3)
    .sort((a, b) => words(a) - words(b))
    .slice(0, MAX_KEYWORDS);
  if (keywords.length === 0) keywords = cleanKeywords([brand.name]);
  subreddits = subreddits.slice(0, MAX_SUBREDDITS);

  const since = new Date(at.getTime() - WINDOW_DAYS * 86_400_000);
  const sources = (deps.sources ?? ((input) => defaultSources(input, deps.fetchImpl)))({
    keywords,
    subreddits,
  });
  const results = await Promise.all(
    sources.map((source) =>
      withinBudget(
        source.search({ terms: keywords, since, limit: 60 }).catch(() => [] as FeedPost[]),
        SOURCE_BUDGET_MS,
      ),
    ),
  );

  const ownName = brand.name.toLowerCase();
  const seen = new Set<string>();
  const matched: FeedPost[] = [];
  let read = 0;
  for (const posts of results) {
    for (const post of posts ?? []) {
      read += 1;
      const key = `${post.network}:${post.externalId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const text = `${post.title ?? ''}\n${post.text}`;
      // A post naming the product already is the product's own, or a customer's.
      if (ownName.length > 2 && text.toLowerCase().includes(ownName)) continue;
      if (!keywords.some((keyword) => containsKeyword(text, keyword))) continue;
      matched.push(post);
    }
  }

  const ranked = matched
    .map((post) => ({ post, pattern: patternIntent(`${post.title ?? ''}\n${post.text}`) }))
    .sort((a, b) => b.pattern - a.pattern || b.post.postedAt.localeCompare(a.post.postedAt))
    .slice(0, JUDGE_LIMIT);

  const scores = new Map<number, { fit: number; reason?: string }>();
  let judged = false;
  if (deps.model && ranked.length > 0) {
    const batches: (typeof ranked)[] = [];
    for (let i = 0; i < ranked.length; i += JUDGE_BATCH)
      batches.push(ranked.slice(i, i + JUDGE_BATCH));
    const verdicts = await Promise.all(
      batches.map(async (batch, b) => {
        const result = await withinBudget(
          judgeLeads(
            deps.model!,
            brand,
            batch.map((row, j) => ({
              id: String(b * JUDGE_BATCH + j),
              source: row.post.network,
              title: row.post.title,
              text: row.post.text,
            })),
          ).catch(() => []),
          JUDGE_BUDGET_MS,
        );
        return result ?? [];
      }),
    );
    for (const verdict of verdicts.flat()) {
      const index = Number(verdict.id);
      if (!Number.isInteger(index) || !ranked[index]) continue;
      judged = true;
      scores.set(index, {
        fit: verdict.intent,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
    }
  }

  const conversations: PreviewConversation[] = ranked
    .map((row, index) => {
      const score = scores.get(index);
      // A batch the model did not answer in time keeps its wording score.
      const fit = score?.fit ?? row.pattern;
      const text = row.post.text.replace(/\s+/g, ' ').trim();
      return {
        source: row.post.network,
        where: whereOf(row.post),
        title: (row.post.title?.trim() || text).slice(0, 160),
        excerpt: text.slice(0, 280),
        url: row.post.url,
        postedAt: row.post.postedAt,
        fit,
        ...(score?.reason ? { reason: score.reason } : {}),
      };
    })
    .filter((row) => row.fit >= SHOW_FLOOR)
    .sort((a, b) => b.fit - a.fit || b.postedAt.localeCompare(a.postedAt))
    .slice(0, SHOW_LIMIT);

  return {
    site: {
      url: brand.url ?? url,
      name: brand.name,
      ...(brand.description ? { description: brand.description.slice(0, 300) } : {}),
    },
    keywords,
    subreddits,
    read,
    conversations,
    judged,
    generatedAt: at.toISOString(),
  };
}

/* -------------------------------------------- recent public conversations -- */

export interface RecentConversation {
  readonly source: string;
  readonly where: string;
  readonly title: string;
  readonly url: string;
  readonly fit: number;
  readonly postedAt: string;
}

/**
 * The highest-intent posts monitors found lately, for the landing page.
 *
 * Only what the post itself made public: where, its title, a link and the
 * fit. Never which product it was found for, which workspace, or the author.
 */
export async function recentPublicConversations(
  db: Client,
  options: { readonly limit?: number; readonly days?: number; readonly now?: Date } = {},
): Promise<RecentConversation[]> {
  const days = options.days ?? 21;
  const since = new Date((options.now ?? new Date()).getTime() - days * 86_400_000).toISOString();
  const rows = await queryAll<{
    source: string;
    container: string | null;
    title: string | null;
    excerpt: string;
    url: string;
    intent: number;
    posted_at: string;
  }>(
    db,
    `SELECT source, container, title, excerpt, url, intent, posted_at FROM community_leads
      WHERE judged = 1 AND intent >= 75 AND posted_at >= ?
        AND source IN ('reddit', 'hackernews', 'bluesky') AND title IS NOT NULL
      ORDER BY intent DESC, posted_at DESC LIMIT 60`,
    [since],
  );
  const out: RecentConversation[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.url)) continue;
    seen.add(row.url);
    const where =
      row.source === 'reddit'
        ? (row.container ?? 'Reddit')
        : row.source === 'hackernews'
          ? 'Hacker News'
          : 'Bluesky';
    out.push({
      source: row.source,
      where,
      title: (row.title ?? row.excerpt).replace(/\s+/g, ' ').trim().slice(0, 140),
      url: row.url,
      fit: Number(row.intent),
      postedAt: row.posted_at,
    });
    if (out.length >= (options.limit ?? 6)) break;
  }
  return out;
}
