/**
 * Reply attribution and the public buyer preview.
 *
 * What has to hold: a drafted reply's product links carry the lead's tag (and
 * UTM where the network has room) while other links are left alone; a pixel
 * event lands on the right lead once per visitor; counts come back on the
 * lead and in the workspace summary; and the preview reads a site, scores the
 * matches, never shows the site's own posts, and refuses private addresses.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { graphemeLength, StubModel } from '@outreachgraph/ai';
import type { Client } from '@outreachgraph/db';
import type { FeedPost, FeedSource } from '@outreachgraph/providers';
import { seedDatabase, SEED, type SeededDatabase } from '../../../apps/api/src/test-seed';
import {
  createLeadMonitor,
  draftCommunityLeadReply,
  getCommunityLead,
  listCommunityLeads,
  scanLeadMonitor,
  updateCommunityLead,
} from './community-leads';
import {
  attributionSummary,
  leadRef,
  parseLeadRef,
  pixelScript,
  recordLeadConversion,
  tagReplyLinks,
} from './reply-attribution';
import {
  brandFromHtml,
  normalizeSiteUrl,
  previewBuyerConversations,
  PreviewInputError,
  recentPublicConversations,
} from './buyer-preview';

setDefaultTimeout(30_000);

let seeded: SeededDatabase | undefined;
afterEach(() => {
  seeded?.cleanup();
  seeded = undefined;
});

const NOW = new Date('2026-12-02T15:00:00Z');
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

function fake(posts: FeedPost[]): FeedSource {
  return {
    network: posts[0]?.network ?? 'reddit',
    slug: posts[0]?.network ?? 'reddit',
    displayName: 'fake',
    async search() {
      return posts;
    },
  } as FeedSource;
}

const POSTS: FeedPost[] = [
  {
    network: 'reddit',
    externalId: 'r1',
    authorHandle: 'sam',
    url: 'https://www.reddit.com/r/devsecops/comments/r1/',
    title: 'Any recommendations for a lightweight SIEM alternative to Splunk?',
    text: 'Any recommendations for a lightweight SIEM alternative to Splunk? 20 servers.',
    postedAt: ago(3),
    container: 'r/devsecops',
  },
  {
    network: 'reddit',
    externalId: 'r2',
    authorHandle: 'pat',
    url: 'https://www.reddit.com/r/startups/comments/r2/',
    title: 'What SIEM do small startups use?',
    text: 'What SIEM do small startups use? We have no security person.',
    postedAt: ago(4),
    container: 'r/startups',
  },
];

const JUDGED = JSON.stringify({
  results: [
    { id: '0', kind: 'seeking', fit: 'high', reason: 'asking for a Splunk alternative' },
    { id: '1', kind: 'seeking', fit: 'high', reason: 'small startup choosing a SIEM' },
  ],
});

async function scanned(label: string): Promise<Client> {
  seeded = await seedDatabase(label);
  const client = seeded.db;
  const monitor = await createLeadMonitor({ db: client }, SEED.workspaceId, {
    name: 'ThreatCrush',
    url: 'https://threatcrush.com',
    keywords: ['siem'],
    subreddits: ['devsecops', 'startups'],
  });
  await scanLeadMonitor(
    { db: client, model: new StubModel(JUDGED), sources: () => [fake(POSTS)], now: NOW },
    SEED.workspaceId,
    monitor.id,
  );
  return client;
}

describe('tagging reply links', () => {
  test('product links get the ref and UTM on Reddit; other links are left alone', () => {
    const text =
      'Try https://www.threatcrush.com/pricing. Demo: https://youtu.be/abc. Also see threatcrush.';
    const tagged = tagReplyLinks(text, {
      productUrl: 'https://threatcrush.com',
      leadId: 'cld_abcdefgh1234',
      source: 'reddit',
    });
    expect(tagged).toContain(
      'https://www.threatcrush.com/pricing?og_ref=og.cld_abcdefgh1234&utm_source=reddit&utm_medium=community_reply&utm_campaign=outreachgraph.',
    );
    expect(tagged).toContain('https://youtu.be/abc.');
  });

  test('Bluesky gets only the ref and still fits in 300', () => {
    const prose = 'Shipping logs to one place and alerting on patterns works well here. '.repeat(5);
    const tagged = tagReplyLinks(`${prose}https://threatcrush.com`, {
      productUrl: 'https://threatcrush.com',
      leadId: 'cld_abcdefgh1234',
      source: 'bluesky',
    });
    expect(tagged).toContain('https://threatcrush.com/?og_ref=og.cld_abcdefgh1234');
    expect(tagged).not.toContain('utm_');
    expect(graphemeLength(tagged)).toBeLessThanOrEqual(300);
  });

  test('refs round-trip and junk is refused', () => {
    expect(parseLeadRef(leadRef('cld_abcdefgh1234'))).toBe('cld_abcdefgh1234');
    expect(parseLeadRef('og.per_abcdefgh1234')).toBeUndefined();
    expect(parseLeadRef('cld_abcdefgh1234')).toBeUndefined();
    expect(parseLeadRef(undefined)).toBeUndefined();
  });

  test('the pixel posts to the public buyers endpoint', () => {
    const script = pixelScript('https://outreachgraph.com/');
    expect(script).toContain('"https://outreachgraph.com/api/v1/public/buyers/px"');
    expect(script).toContain('sendBeacon');
  });
});

describe('drafts and conversions', () => {
  test('a draft tags the product link; a strict subreddit draft carries none', async () => {
    const client = await scanned('attr-draft');
    const leads = await listCommunityLeads(client, SEED.workspaceId);
    const open = leads.find((lead) => lead.container === 'r/devsecops')!;
    const strict = leads.find((lead) => lead.container === 'r/startups')!;
    expect(open.linkPolicy).toBe('allowed');
    expect(strict.linkPolicy).toBe('none');

    const model = new StubModel('I work on ThreatCrush: https://threatcrush.com covers this.');
    const drafted = await draftCommunityLeadReply({ db: client, model }, SEED.workspaceId, open.id);
    expect(drafted?.replyDraft).toContain(`og_ref=og.${open.id}`);
    expect(drafted?.replyDraft).toContain('utm_source=reddit');

    const strictDraft = await draftCommunityLeadReply(
      { db: client, model },
      SEED.workspaceId,
      strict.id,
    );
    expect(model.calls[1]?.system).toContain('No links at all');
    expect(strictDraft?.replyDraft).not.toContain('http');
  });

  test('pixel events count once per visitor and show on the lead and summary', async () => {
    const client = await scanned('attr-pixel');
    const [lead] = await listCommunityLeads(client, SEED.workspaceId);
    const ref = leadRef(lead!.id);

    expect(await recordLeadConversion(client, { ref, event: 'visit', visitor: 'v1' })).toEqual({
      recorded: true,
      leadId: lead!.id,
      event: 'visit',
    });
    expect(
      (await recordLeadConversion(client, { ref, event: 'visit', visitor: 'v1' })).recorded,
    ).toBe(false);
    await recordLeadConversion(client, { ref, event: 'visit', visitor: 'v2' });
    await recordLeadConversion(client, { ref, event: 'signup', visitor: 'v2' });
    await recordLeadConversion(client, { ref, event: 'purchase', visitor: 'v2', value: 49.5 });
    expect(
      await recordLeadConversion(client, {
        ref: 'og.cld_nosuchlead123',
        event: 'visit',
        visitor: 'v',
      }),
    ).toEqual({ recorded: false, reason: 'unknown_ref' });
    expect(
      (await recordLeadConversion(client, { ref, event: 'hack', visitor: 'v' })).recorded,
    ).toBe(false);

    const read = await getCommunityLead(client, SEED.workspaceId, lead!.id);
    expect(read?.conversions).toEqual({ visits: 2, signups: 1, purchases: 1, revenueCents: 4950 });

    await updateCommunityLead(client, SEED.workspaceId, lead!.id, { status: 'replied' });
    const summary = await attributionSummary(client, SEED.workspaceId);
    expect(summary).toMatchObject({
      replies: 1,
      visits: 2,
      signups: 1,
      purchases: 1,
      revenueCents: 4950,
    });
  });

  test('the landing page sees where and what, never who', async () => {
    const client = await scanned('attr-recent');
    const recent = await recentPublicConversations(client, { now: NOW });
    expect(recent.length).toBe(2);
    expect(recent[0]).toEqual({
      source: 'reddit',
      where: expect.stringMatching(/^r\//),
      title: expect.any(String),
      url: expect.stringContaining('reddit.com'),
      fit: 88,
      postedAt: expect.any(String),
    });
    expect(JSON.stringify(recent)).not.toContain('sam');
    expect(JSON.stringify(recent)).not.toContain('ThreatCrush');
  });
});

describe('public buyer preview', () => {
  const HTML = `<html><head><title>Acme Logs | Log search for small teams</title>
    <meta name="description" content="Search and alert on your server logs &amp; more."></head>
    <body><h1>Logs without the Splunk bill</h1></body></html>`;

  const site = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/robots.txt')) return new Response('', { status: 404 });
    return new Response(HTML, { headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  const publicLookup = async () => ['93.184.216.34'];

  test('normalizes what people type', () => {
    expect(normalizeSiteUrl('acme.dev')).toBe('https://acme.dev/');
    expect(normalizeSiteUrl(' https://www.acme.dev/pricing?x=1#a ')).toBe(
      'https://www.acme.dev/pricing',
    );
    expect(() => normalizeSiteUrl('localhost')).toThrow(PreviewInputError);
    expect(() => normalizeSiteUrl('')).toThrow(PreviewInputError);
  });

  test('reads the brand from the page', () => {
    const brand = brandFromHtml(HTML, 'https://acme.dev/');
    expect(brand.name).toBe('Acme Logs');
    expect(brand.description).toContain('Search and alert on your server logs & more.');
    expect(brand.description).toContain('Logs without the Splunk bill');
  });

  test('scores matches, drops its own posts and anything below the floor', async () => {
    const posts: FeedPost[] = [
      ...POSTS,
      {
        network: 'hackernews',
        externalId: 'h1',
        authorHandle: 'acme',
        url: 'https://news.ycombinator.com/item?id=1',
        text: 'Show HN: Acme Logs, a SIEM for small teams',
        postedAt: ago(1),
      },
      {
        network: 'bluesky',
        externalId: 'b1',
        authorHandle: 'x',
        url: 'https://bsky.app/profile/x/post/b1',
        text: 'Our SIEM vendor just raised prices again, news at 11',
        postedAt: ago(2),
      },
    ];
    const model = new StubModel([
      JSON.stringify({ keywords: ['siem', 'log search'], subreddits: ['devsecops'] }),
      JSON.stringify({
        results: [
          { id: '0', kind: 'seeking', fit: 'high', reason: 'wants a Splunk alternative' },
          { id: '1', kind: 'seeking', fit: 'medium', reason: 'choosing a SIEM' },
          { id: '2', kind: 'discussion', fit: 'low', reason: 'news' },
        ],
      }),
    ]);
    const preview = await previewBuyerConversations(
      { model, fetchImpl: site, lookup: publicLookup, sources: () => [fake(posts)], now: NOW },
      'acme.dev',
    );
    expect(preview.site.name).toBe('Acme Logs');
    expect(preview.keywords).toEqual(['siem', 'log search']);
    expect(preview.judged).toBe(true);
    expect(preview.read).toBe(4);
    expect(preview.conversations.map((c) => c.fit)).toEqual([88, 75]);
    expect(preview.conversations[0]?.where).toBe('r/devsecops');
    expect(JSON.stringify(preview)).not.toContain('Show HN');
  });

  test('refuses a site that resolves to a private address', async () => {
    await expect(
      previewBuyerConversations(
        { fetchImpl: site, lookup: async () => ['10.0.0.5'], sources: () => [], now: NOW },
        'intranet.example',
      ),
    ).rejects.toBeInstanceOf(PreviewInputError);
  });
});
