/**
 * Buyer-lead autopilot: a product with a URL gets a monitor without anyone
 * asking, a monitor with unmatchable keywords gets new ones at most weekly,
 * and fresh leads over the floor get replies drafted.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { StubModel } from '@outreachgraph/ai';
import { queryOne, type Client } from '@outreachgraph/db';
import type { FeedPost, FeedSource } from '@outreachgraph/providers';
import { seedDatabase, SEED, type SeededDatabase } from '../../../apps/api/src/test-seed';
import {
  autoDraftLeadReplies,
  needsRetune,
  provisionLeadMonitors,
  retuneLeadMonitors,
  unmatchable,
} from './buyer-leads-autopilot';
import {
  createLeadMonitor,
  getLeadMonitor,
  listCommunityLeads,
  listLeadMonitors,
  scanLeadMonitor,
} from './community-leads';

setDefaultTimeout(60_000);

let seeded: SeededDatabase | undefined;
afterEach(() => {
  seeded?.cleanup();
  seeded = undefined;
});

const NOW = new Date('2026-12-02T15:00:00Z');
const SUGGESTION = JSON.stringify({
  keywords: ['siem', 'splunk', 'fail2ban'],
  subreddits: ['sysadmin'],
});

async function db(label: string): Promise<Client> {
  seeded = await seedDatabase(label);
  return seeded.db;
}

describe('buyer-lead autopilot', () => {
  test('every real product with a URL gets one monitor, once', async () => {
    const client = await db('auto-provision');
    const model = new StubModel(SUGGESTION);
    expect(await provisionLeadMonitors({ db: client, model, now: NOW })).toEqual([]);

    await client.execute({
      sql: "UPDATE offerings SET url = 'https://threatcrush.com', name = 'ThreatCrush' WHERE id = ?",
      args: [SEED.offeringId],
    });
    const created = await provisionLeadMonitors({ db: client, model, now: NOW });
    expect(created).toHaveLength(1);
    const [monitor] = await listLeadMonitors(client, SEED.workspaceId);
    expect(monitor?.offeringId).toBe(SEED.offeringId);
    expect(monitor?.keywords).toEqual(['siem', 'splunk', 'fail2ban']);
    expect(await provisionLeadMonitors({ db: client, model, now: NOW })).toEqual([]);
    expect(await provisionLeadMonitors({ db: client, now: NOW })).toEqual([]);
  });

  test('long descriptive keywords are retuned, then left alone for a week', async () => {
    const client = await db('auto-retune');
    const monitor = await createLeadMonitor({ db: client }, SEED.workspaceId, {
      name: 'ThreatCrush',
      url: 'https://threatcrush.com',
      keywords: ['linux server security tool', 'siem'],
      subreddits: ['linux'],
    });
    expect(unmatchable('linux server security tool')).toBe(true);
    expect(unmatchable('ssh brute force')).toBe(false);

    const model = new StubModel([
      SUGGESTION,
      JSON.stringify({ phrases: ['keep getting brute forced'] }),
    ]);
    expect(await retuneLeadMonitors({ db: client, model, now: NOW })).toEqual([monitor.id]);
    const tuned = await getLeadMonitor(client, SEED.workspaceId, monitor.id);
    expect(tuned?.keywords).toEqual(['siem', 'splunk', 'fail2ban']);
    expect(tuned?.subreddits).toEqual(['sysadmin']);
    expect(tuned?.painPhrases).toEqual(['keep getting brute forced']);

    const later = new Date(NOW.getTime() + 86_400_000);
    expect(await retuneLeadMonitors({ db: client, model, now: later })).toEqual([]);
    const row = await queryOne<{ tuned_at: string }>(
      client,
      'SELECT tuned_at FROM lead_monitors WHERE id = ?',
      [monitor.id],
    );
    expect(row?.tuned_at).toBe(NOW.toISOString());
  });

  test('a monitor whose last scan read nothing is due; a working one is not', () => {
    const base = { keywords: ['siem'], lastScannedAt: NOW.toISOString() };
    expect(needsRetune({ ...base, lastResult: { read: 0 } as never }, null, NOW)).toBe(true);
    expect(needsRetune({ ...base, lastResult: { read: 12 } as never }, null, NOW)).toBe(false);
    expect(needsRetune({ ...base, lastResult: { read: 0 } as never }, NOW.toISOString(), NOW)).toBe(
      false,
    );
  });

  test('fresh leads over the floor get a reply drafted, once', async () => {
    const client = await db('auto-draft');
    const monitor = await createLeadMonitor({ db: client }, SEED.workspaceId, {
      name: 'ThreatCrush',
      url: 'https://threatcrush.com',
      keywords: ['siem'],
      subreddits: ['devsecops'],
    });
    const posts: FeedPost[] = [
      {
        network: 'reddit',
        externalId: 'r1',
        authorHandle: 'sam',
        url: 'https://www.reddit.com/r/devsecops/comments/r1/',
        title: 'Lightweight SIEM alternative to Splunk?',
        text: 'Any recommendations for a lightweight SIEM alternative to Splunk?',
        postedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
        container: 'r/devsecops',
      },
    ];
    const source = {
      network: 'reddit',
      slug: 'reddit',
      displayName: 'r',
      search: async () => posts,
    };
    await scanLeadMonitor(
      {
        db: client,
        model: new StubModel(
          JSON.stringify({ results: [{ id: '0', kind: 'seeking', fit: 'high', reason: 'x' }] }),
        ),
        sources: () => [source as FeedSource],
        now: NOW,
      },
      SEED.workspaceId,
      monitor.id,
    );
    const model = new StubModel('I work on ThreatCrush: https://threatcrush.com does this.');
    const drafted = await autoDraftLeadReplies({ db: client, model, now: NOW });
    expect(drafted).toHaveLength(1);
    const [lead] = await listCommunityLeads(client, SEED.workspaceId);
    expect(lead?.replyDraft).toContain('og_ref=og.');
    expect(await autoDraftLeadReplies({ db: client, model, now: NOW })).toEqual([]);
  });
});
