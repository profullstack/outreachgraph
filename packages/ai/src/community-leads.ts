/**
 * Buyer leads from public communities: the model's three jobs.
 *
 *   judge     score each post for buyer intent toward one brand (0-100), with a
 *             one-line reason. A vendor announcing its own product, a contest,
 *             a news link or a hiring post is not a buyer, however well it
 *             matches the keywords: those are what a keyword match is mostly
 *             made of, and the digest is only worth opening if they are gone.
 *   draft     a reply a human can paste into the thread. Helpful first,
 *             disclosed affiliation, the product named once and only where it
 *             answers the question. Never posted by the product.
 *   suggest   keywords and subreddits for a brand, so a monitor works the
 *             moment it is created from nothing but a name and a URL.
 *
 * No model, a refusal or unreadable output all mean "no verdict": the caller
 * falls back to the deterministic wording classifier and says so.
 */

import type { TextModel } from './model';

export interface LeadBrand {
  readonly name: string;
  readonly url?: string | undefined;
  readonly description?: string | undefined;
  /** A short demo video, the one link a reply may carry besides the URL. */
  readonly demoUrl?: string | undefined;
}

export interface LeadJudgeInput {
  readonly id: string;
  readonly source: string;
  readonly title?: string | undefined;
  readonly text: string;
}

export interface LeadJudgement {
  readonly id: string;
  /** 0-100: how likely the author is to buy something like the brand soon. */
  readonly intent: number;
  readonly reason: string;
}

function brandBlock(brand: LeadBrand): string {
  return [
    `Brand: ${brand.name}`,
    brand.url ? `URL: ${brand.url}` : '',
    brand.description ? `What it does: ${brand.description.slice(0, 800)}` : '',
    brand.demoUrl ? `Demo video: ${brand.demoUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const JUDGE_SYSTEM = `You read public posts from Reddit, Hacker News and Bluesky and classify each one for a salesperson at one brand. Answer two questions per post; the score is computed from your answers.

kind: what the AUTHOR is doing in this post.
- "seeking": asking for a tool, service, recommendation or alternative in the brand's area, or comparing options to pick one.
- "problem": describes a concrete problem they have right now that the brand's product would solve, and asks for help with it.
- "discussion": on-topic talk with no sign this author wants a product: news, opinions, tutorials, sharing a setup, already happy with a tool, learning or studying, career questions, rants.
- "promo": the author is selling or recruiting: a vendor or reseller advertising a product, a course or training, a changelog or launch, a job post, a "who is hiring" or "who wants to be hired" thread, a contest or game.
- "offtopic": the keyword means something else here, or the post has nothing to do with the brand's area.

fit: how well the brand's product answers this author's need. "high": directly. "medium": partly or adjacent. "low": not really.

When torn between two kinds, pick the less buyer-like one. Return exactly one result for every post, in the order given.
reason: one short sentence a salesperson would find useful ("asking for a SIEM alternative to Splunk for a 20-person team").
Return only JSON: {"results": [{"id": "<id>", "kind": "seeking", "fit": "high", "reason": "..."}]}.`;

/** Intent from the judge's two answers. Deterministic, so a model cannot anchor on a number. */
const KIND_INTENT: Record<string, number> = {
  seeking: 88,
  problem: 72,
  discussion: 35,
  promo: 5,
  offtopic: 0,
};
const FIT_FACTOR: Record<string, number> = { high: 1, medium: 0.85, low: 0.5 };

export function intentFromJudgement(kind: string, fit: string): number {
  const base = KIND_INTENT[kind.trim().toLowerCase()];
  if (base === undefined) return 0;
  return Math.round(base * (FIT_FACTOR[fit.trim().toLowerCase()] ?? 0.5));
}

/** Judge up to ten posts per call. Returns [] when the model gives nothing usable. */
export async function judgeLeads(
  model: TextModel,
  brand: LeadBrand,
  posts: readonly LeadJudgeInput[],
): Promise<LeadJudgement[]> {
  if (!posts.length) return [];
  const user =
    `${brandBlock(brand)}\n\n` +
    posts
      .map(
        (post) =>
          `--- id: ${post.id}\nsource: ${post.source}\n${post.title ? `title: ${post.title}\n` : ''}` +
          post.text.replace(/\s+/g, ' ').slice(0, 1200),
      )
      .join('\n\n');
  const generated = await model.generate({ system: JUDGE_SYSTEM, user, maxTokens: 2000 });
  if (generated.refused) return [];
  return parseLeadJudgements(generated.text);
}

function jsonObject(raw: string): Record<string, unknown> | undefined {
  const match = /\{[\s\S]*\}/.exec(raw);
  if (!match) return undefined;
  try {
    return JSON.parse(match[0]) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export function parseLeadJudgements(raw: string): LeadJudgement[] {
  const parsed = jsonObject(raw);
  const results = Array.isArray(parsed?.results)
    ? (parsed.results as Record<string, unknown>[])
    : [];
  return results
    .filter((entry) => typeof entry.id === 'string' || typeof entry.id === 'number')
    .map((entry) => {
      // Classified answers (kind + fit) are the current format; a bare number
      // is still read, for older prompts and test fixtures.
      const raw = Number(entry.intent);
      const intent =
        typeof entry.kind === 'string'
          ? intentFromJudgement(entry.kind, typeof entry.fit === 'string' ? entry.fit : 'low')
          : Number.isFinite(raw)
            ? Math.max(0, Math.min(100, Math.round(raw)))
            : 0;
      return {
        id: String(entry.id).trim(),
        intent,
        reason: typeof entry.reason === 'string' ? entry.reason.trim().slice(0, 240) : '',
      };
    });
}

const DRAFT_SYSTEM_HEAD = `You write a reply to a public community post on behalf of someone who works on a product. A human will read your draft, edit it and post it themselves.

Rules:
- Answer the person's actual question or problem first, with something genuinely useful even if they never use the product.
- Mention the product at most once, only where it fits, and disclose the affiliation plainly ("I work on X" / "I built X").
- Match the community's tone: plain, short, no marketing language, no emojis, no hashtags, no exclamation marks.
{{LENGTH}}
- No greeting line, no sign-off.
{{LINKS}}
- Never claim features you were not told about. Never invent numbers or customers.
Return only the reply text.`;

const LINK_RULE =
  '- At most one link: the demo video when there is one (showing beats describing), otherwise the product URL.';
const NO_LINK_RULE =
  '- No links at all: this community bans self-promotional links. Name the product in plain words, once, only where it helps.';

/**
 * Communities whose rules ban self-promotion or links to your own product.
 *
 * Deliberately conservative: a link in one of these gets the reply removed and
 * the account banned, and a reply without one still does its job. Reddit
 * refuses servers, so the rules cannot be read live; the list is the rules as
 * those subreddits publish them, lowercase, without the `r/`.
 */
const NO_LINK_SUBREDDITS: ReadonlySet<string> = new Set([
  'askreddit',
  'askscience',
  'explainlikeimfive',
  'personalfinance',
  'legaladvice',
  'programming',
  'cscareerquestions',
  'sysadmin',
  'netsec',
  'cybersecurity',
  'entrepreneur',
  'startups',
  'smallbusiness',
  'marketing',
  'digitalmarketing',
  'digital_marketing',
  'seo',
  'sales',
  'freelance',
  'accounting',
  'humanresources',
  'productmanagement',
  'askmarketing',
  'technology',
  'linux',
  'webdev',
]);

/** Whether a reply in this community may carry a link to the product. */
export type LinkPolicy = 'allowed' | 'none';

/** The link rule for one community: Reddit's strict subreddits take none. */
export function linkPolicyFor(source: string, container?: string | undefined): LinkPolicy {
  if (source !== 'reddit' || !container) return 'allowed';
  const sub = container
    .trim()
    .replace(/^\/?r\//i, '')
    .toLowerCase();
  return NO_LINK_SUBREDDITS.has(sub) ? 'none' : 'allowed';
}

/** Removes every URL from a draft, for a community that bans links. */
export function stripLinks(text: string): string {
  return text
    .replace(/\(?\s*https?:\/\/[^\s)]+\s*\)?/g, ' ')
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/:\s*$/gm, '.')
    .trim();
}

export interface LeadReplyInput {
  readonly source: string;
  readonly container?: string | undefined;
  readonly title?: string | undefined;
  readonly text: string;
}

/**
 * Hard ceilings for a reply, in graphemes, by where the post lives. Bluesky
 * rejects a post over 300, and social.w3bs.org is a Bluesky PDS with the same
 * lexicon, so the same 300. Reddit and Hacker News have no practical limit.
 */
const REPLY_LIMITS: Readonly<Record<string, number>> = { bluesky: 300, w3bs: 300, x: 280 };

export function replyLimitFor(source: string): number | undefined {
  return REPLY_LIMITS[source];
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** What Bluesky counts: graphemes, not UTF-16 units. */
export function graphemeLength(text: string): number {
  let n = 0;
  for (const _ of segmenter.segment(text)) n++;
  return n;
}

function graphemeSlice(text: string, limit: number): string {
  return [...segmenter.segment(text)]
    .slice(0, Math.max(0, limit))
    .map((s) => s.segment)
    .join('');
}

/**
 * Fits a reply under `limit` without dropping its link: the prose is cut at
 * the last sentence (else word) that fits beside the link, never mid-word.
 */
export function fitReply(text: string, limit: number): string {
  const trimmed = text.trim();
  if (graphemeLength(trimmed) <= limit) return trimmed;
  const url = /https?:\/\/\S+/.exec(trimmed)?.[0]?.replace(/[).,;:!?]+$/, '');
  const prose = url
    ? trimmed
        .replace(url, ' ')
        .replace(/\s+([.,;:!?])/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
    : trimmed;
  const room = url ? limit - graphemeLength(url) - 1 : limit;
  let body = graphemeSlice(prose, room);
  if (body.length < prose.length) {
    const sentence = Math.max(
      body.lastIndexOf('. '),
      body.lastIndexOf('? '),
      body.lastIndexOf('! '),
    );
    if (sentence > body.length * 0.4) body = body.slice(0, sentence + 1);
    else {
      const space = body.lastIndexOf(' ');
      body = `${(space > body.length * 0.6 ? body.slice(0, space) : graphemeSlice(body, room - 1)).replace(/[\s,;:]+$/, '')}…`;
    }
  }
  return url ? `${body.trim()} ${url}` : body.trim();
}

function draftSystem(limit: number | undefined, links: LinkPolicy = 'allowed'): string {
  const length = limit
    ? `- HARD LIMIT: at most ${limit - 30} characters in total, the link included; the network rejects anything longer. One to three short sentences.`
    : '- 40-120 words.';
  return DRAFT_SYSTEM_HEAD.replace('{{LENGTH}}', length).replace(
    '{{LINKS}}',
    links === 'none' ? NO_LINK_RULE : LINK_RULE,
  );
}

function cleanDraft(raw: string): string {
  return raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
}

/** A reply draft, or undefined when the model refused or returned nothing. */
export async function draftLeadReply(
  model: TextModel,
  brand: LeadBrand,
  post: LeadReplyInput,
): Promise<string | undefined> {
  const limit = replyLimitFor(post.source);
  const links = linkPolicyFor(post.source, post.container);
  const system = draftSystem(limit, links);
  const user =
    `${links === 'none' ? brandBlock({ ...brand, demoUrl: undefined }) : brandBlock(brand)}\n\nPost (${post.source}${post.container ? `, ${post.container}` : ''}):\n` +
    `${post.title ? `${post.title}\n\n` : ''}${post.text.slice(0, 3000)}`;
  const generated = await model.generate({ system, user, maxTokens: limit ? 250 : 600 });
  if (generated.refused) return undefined;
  let text = cleanDraft(generated.text);
  // The prompt asks; this makes sure. A model that slips a link into a
  // no-links subreddit costs the account, not just the reply.
  if (links === 'none') text = stripLinks(text);
  if (text.length === 0) return undefined;
  if (!limit) return text.slice(0, 2000);

  // Models count characters badly. One rewrite asking for a shorter version
  // beats a cut; the cut is the backstop so a draft never lands over the limit.
  if (graphemeLength(text) > limit) {
    const retry = await model.generate({
      system,
      user: `${user}\n\nYour draft was ${graphemeLength(text)} characters, over the ${limit}-character limit:\n${text}\n\nRewrite it in at most ${limit - 40} characters, link included. Return only the reply.`,
      maxTokens: 250,
    });
    const shorter = retry.refused ? '' : cleanDraft(retry.text);
    if (shorter && graphemeLength(shorter) < graphemeLength(text)) text = shorter;
  }
  return fitReply(text, limit);
}

export interface MonitorSuggestion {
  readonly keywords: readonly string[];
  readonly subreddits: readonly string[];
}

const SUGGEST_SYSTEM = `You set up social listening for a product. Given the brand, return:
- keywords: 6-12 terms, each matched verbatim in post text, so they must be words people actually type: mostly 1-2 words, never more than 3. Include the category name ("siem", "crm"), at least 3 well-known competitor or tool names ("splunk", "fail2ban", "hubspot"), and the shortest wording of the problems it solves ("brute force", "cold email"). Not descriptive phrases like "linux server security tool". Lowercase. No brand name of the product itself.
- subreddits: 6-12 real, active, public subreddits where those buyers post (names only, no r/ prefix).
Return only JSON: {"keywords": ["..."], "subreddits": ["..."]}.`;

export async function suggestMonitor(
  model: TextModel,
  brand: LeadBrand,
): Promise<MonitorSuggestion | undefined> {
  const generated = await model.generate({
    system: SUGGEST_SYSTEM,
    user: brandBlock(brand),
    maxTokens: 800,
  });
  if (generated.refused) return undefined;
  return parseMonitorSuggestion(generated.text);
}

export function parseMonitorSuggestion(raw: string): MonitorSuggestion | undefined {
  const parsed = jsonObject(raw);
  if (!parsed) return undefined;
  const list = (value: unknown): string[] =>
    Array.isArray(value)
      ? [
          ...new Set(
            value
              .map((v) =>
                String(v)
                  .trim()
                  .replace(/^\/?r\//i, ''),
              )
              .filter(Boolean),
          ),
        ]
      : [];
  const keywords = list(parsed.keywords)
    .map((k) => k.toLowerCase())
    .filter((k) => k.length >= 3 && k.length <= 60)
    .slice(0, 12);
  const subreddits = list(parsed.subreddits)
    .filter((s) => /^[A-Za-z0-9_]{2,21}$/.test(s))
    .slice(0, 12);
  if (keywords.length === 0 && subreddits.length === 0) return undefined;
  return { keywords, subreddits };
}

const PAIN_SYSTEM = `You write the search phrases that find people at the moment a problem hits them.
Given a product, list the words its buyers type when they are stuck: the complaint itself, first person or as a question, the way it shows up in a post title or a reply. Not the product category, not marketing words, not "SaaS", "startup", "tool", "platform", not the product's name.
Good: "can't find communities", "nobody sees my posts", "no one replies to my cold emails", "got only 2 users".
Bad: "social media management", "best scheduling tool", "SaaS marketing".
8-15 phrases, 2-6 words each, lowercase, no punctuation except apostrophes. Cover different moments: before they know a fix exists, while a workaround fails, after giving up.
Return only JSON: {"phrases": ["..."]}.`;

/** Words a pain phrase may not be built on: they find people discussing products, not people with the problem. */
const CATEGORY = /\b(?:saas|startups?|platform|software|solution)\b/;

/**
 * Tidy pain phrases: lowercase, 2-6 words, no category words or brand name,
 * no duplicates, at most 15.
 */
export function cleanPainPhrases(phrases: readonly unknown[], brandName?: string): string[] {
  const brand = brandName?.trim().toLowerCase();
  const out: string[] = [];
  for (const raw of phrases) {
    const phrase = String(raw)
      .toLowerCase()
      .replace(/[\u2018\u2019`]/g, "'")
      .replace(/[^a-z0-9' ]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const words = phrase.split(' ').filter(Boolean);
    if (words.length < 2 || words.length > 6) continue;
    if (CATEGORY.test(phrase) || (brand && phrase.includes(brand))) continue;
    if (!out.includes(phrase)) out.push(phrase);
  }
  return out.slice(0, 15);
}

/** Pain phrases for a brand, or [] when the model refused or returned nothing usable. */
export async function suggestPainPhrases(model: TextModel, brand: LeadBrand): Promise<string[]> {
  const generated = await model.generate({
    system: PAIN_SYSTEM,
    user: brandBlock(brand),
    maxTokens: 600,
  });
  if (generated.refused) return [];
  const parsed = jsonObject(generated.text);
  return cleanPainPhrases(Array.isArray(parsed?.phrases) ? parsed.phrases : [], brand.name);
}
