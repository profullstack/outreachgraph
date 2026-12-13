/**
 * Narrowing the queue to what can actually be approved.
 *
 * The queue was one undifferentiated list, which made it unusable in practice.
 * Production held 73 `refresh_research` cards — internal actions that have no
 * message by definition and never will — against a single email waiting for a
 * decision. Every one of the 73 renders as a card with nothing written on it,
 * so the page read as "the composer is broken" when it was really "you are
 * looking at the wrong 73 rows".
 */

import { afterEach, describe, expect, test } from 'bun:test';
import type { Hono } from 'hono';
import { now, type Client } from '@outreachgraph/db';
import { createApp } from './app';
import type { AppEnv, RequestActor } from './context';
import { seedDatabase, SEED, type SeededDatabase } from './test-seed';

const ACTOR: RequestActor = {
  userId: SEED.userId,
  workspaceId: SEED.workspaceId,
  organizationId: SEED.organizationId,
  role: 'owner',
};

let active: SeededDatabase | undefined;

afterEach(() => {
  active?.cleanup();
  active = undefined;
});

interface Queue {
  recommendations: { id: string; action: string; network: string; bucket: string }[];
  counts: {
    buckets: { all: number; ready: number; needs_draft: number; research: number };
    channels: { all: number; email: number; social: number; web: number };
  };
  filter: string;
  channel: string;
}

async function harness(label: string): Promise<{ app: Hono<AppEnv>; db: Client }> {
  const seeded = await seedDatabase(label);
  active = seeded;
  return { app: createApp({ db: seeded.db, authenticate: async () => ACTOR }), db: seeded.db };
}

/** A pending recommendation of the given kind, with or without a draft. */
async function add(
  db: Client,
  id: string,
  action: string,
  network: string,
  withDraft: boolean,
  recipient?: string | null,
): Promise<void> {
  const stamp = now();

  await db.execute({
    sql: `INSERT INTO recommendations (id, workspace_id, campaign_id, person_id, action,
          network, priority, reason, trigger_signal_id, policy_status, policy_version,
          expected_goal, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 50, 'Queued.', ?, 'allow_with_approval', '2026-08-11',
          'start_conversation', 'pending', ?)`,
    args: [
      id,
      SEED.workspaceId,
      SEED.campaignId,
      SEED.personId,
      action,
      network,
      SEED.signalId,
      stamp,
    ],
  });

  const address =
    recipient === undefined
      ? action === 'send_email' && network === 'email'
        ? `${id}@acme.com`
        : null
      : recipient;
  if (address) {
    await db.execute({
      sql: `INSERT INTO social_identities (id, person_id, network, handle, platform_user_id,
            confidence, source_type, verified_by, first_seen_at)
            VALUES (?, ?, 'email', ?, ?, 0.9, 'public_web', '[]', ?)`,
      args: [`sid_${id}`, SEED.personId, address, address, stamp],
    });
  }

  if (withDraft) {
    await db.execute({
      sql: `INSERT INTO drafts (id, workspace_id, recommendation_id, body, grounded_signal_ids,
            checks_json, created_at, updated_at)
            VALUES (?, ?, ?, 'A written message.', '[]', '[]', ?, ?)`,
      args: [`drf_${id}`, SEED.workspaceId, id, stamp, stamp],
    });
  }
}

async function queue(app: Hono<AppEnv>, filter?: string, channel?: string): Promise<Queue> {
  const suffix = filter ? `&filter=${filter}` : '';
  const channelSuffix = channel ? `&channel=${channel}` : '';
  const response = await app.request(`/api/v1/recommendations?limit=50${suffix}${channelSuffix}`);
  expect(response.status).toBe(200);
  return (await response.json()) as Queue;
}

describe('filtering the approval queue', () => {
  test('cold email cards without a usable buyer address never enter approvals', async () => {
    const { app, db } = await harness('filter-unsendable-email');
    await add(db, 'rec_support', 'send_email', 'email', true, 'support@loops.so');
    await add(db, 'rec_no_address', 'send_email', 'email', true, null);

    const { recommendations, counts } = await queue(app, 'all');

    expect(recommendations.map((row) => row.id)).not.toContain('rec_support');
    expect(recommendations.map((row) => row.id)).not.toContain('rec_no_address');
    expect(counts.buckets.all).toBe(1);
  });

  test('ready shows only outbound work that has a message written', async () => {
    const { app, db } = await harness('filter-ready');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);
    await add(db, 'rec_email_undrafted', 'send_email', 'email', false);
    await add(db, 'rec_email_drafted', 'send_email', 'email', true);

    const ready = await queue(app, 'ready');
    const ids = ready.recommendations.map((r) => r.id);

    expect(ids).toContain('rec_email_drafted');
    expect(ids).not.toContain('rec_email_undrafted');
    expect(ids).not.toContain('rec_research_1');
  });

  test('a legacy email handle without an at sign does not break the ready queue', async () => {
    const { app, db } = await harness('filter-legacy-email-handle');
    await add(db, 'rec_legacy', 'send_email', 'email', true, 'unknown');

    const ready = await queue(app, 'ready');
    const ids = ready.recommendations.map((row) => row.id);
    expect(ids).toContain('rec_reply');
    expect(ids).not.toContain('rec_legacy');
  });

  test('research is the bucket the blank cards belong in', async () => {
    const { app, db } = await harness('filter-research');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);
    await add(db, 'rec_email_drafted', 'send_email', 'email', true);

    const research = await queue(app, 'research');
    const ids = research.recommendations.map((r) => r.id);

    expect(ids).toContain('rec_research_1');
    expect(ids).not.toContain('rec_email_drafted');
  });

  test('needs_draft separates "no message yet" from "never has one"', async () => {
    const { app, db } = await harness('filter-needs-draft');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);
    await add(db, 'rec_email_undrafted', 'send_email', 'email', false);

    const pending = await queue(app, 'needs_draft');
    const ids = pending.recommendations.map((r) => r.id);

    // Both look blank on the page; only one of them is a problem.
    expect(ids).toContain('rec_email_undrafted');
    expect(ids).not.toContain('rec_research_1');
  });

  test('the counts are what tell you where the queue actually is', async () => {
    const { app, db } = await harness('filter-counts');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);
    await add(db, 'rec_research_2', 'refresh_research', 'website', false);
    await add(db, 'rec_email_drafted', 'send_email', 'email', true);

    const { counts } = await queue(app, 'all');

    // The seeded fixture contributes one drafted outbound card of its own.
    expect(counts.buckets.research).toBe(2);
    expect(counts.buckets.ready).toBeGreaterThanOrEqual(1);
    expect(counts.buckets.all).toBe(
      counts.buckets.ready + counts.buckets.needs_draft + counts.buckets.research,
    );
  });

  /**
   * The page fetches `all` once and the tabs pick from it in the browser, so
   * the bucket on each row is what the tabs actually sort by. If it ever
   * disagreed with the counts the tabs would show a number next to a list
   * that contradicts it.
   */
  test('every card names its bucket, and the buckets add up to the counts', async () => {
    const { app, db } = await harness('filter-buckets');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);
    await add(db, 'rec_research_2', 'refresh_research', 'website', false);
    await add(db, 'rec_email_undrafted', 'send_email', 'email', false);
    await add(db, 'rec_email_drafted', 'send_email', 'email', true);

    const { recommendations, counts } = await queue(app, 'all');
    const bucketOf = (id: string) => recommendations.find((r) => r.id === id)?.bucket;

    expect(bucketOf('rec_research_1')).toBe('research');
    expect(bucketOf('rec_email_undrafted')).toBe('needs_draft');
    expect(bucketOf('rec_email_drafted')).toBe('ready');

    // What the client-side tabs do, done here: filtering by bucket has to
    // land on the same number the badge shows.
    for (const bucket of ['ready', 'needs_draft', 'research'] as const) {
      expect(recommendations.filter((r) => r.bucket === bucket)).toHaveLength(
        counts.buckets[bucket],
      );
    }
  });

  test('the bucket survives a narrowed query', async () => {
    const { app, db } = await harness('filter-buckets-narrowed');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);
    await add(db, 'rec_email_undrafted', 'send_email', 'email', false);

    // The bucket is computed in the SELECT, so narrowing the WHERE clause
    // shifts every placeholder after it — the classic way this breaks is a
    // filtered query binding the wrong arguments.
    const needsDraft = await queue(app, 'needs_draft');
    expect(needsDraft.recommendations.map((r) => r.id)).toContain('rec_email_undrafted');
    expect(needsDraft.recommendations.every((r) => r.bucket === 'needs_draft')).toBe(true);

    const research = await queue(app, 'research');
    expect(research.recommendations.map((r) => r.id)).toContain('rec_research_1');
    expect(research.recommendations.every((r) => r.bucket === 'research')).toBe(true);
  });

  test('an unknown filter shows the queue rather than failing', async () => {
    const { app, db } = await harness('filter-unknown');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);

    // A stale bookmark should not be a 400.
    const body = await queue(app, 'nonsense');
    expect(body.filter).toBe('all');
  });
});

/**
 * The second axis: what acting on a card would actually mean.
 *
 * Stage answers "is this ready", which is not the question someone with an
 * hour is asking. Email is the only channel that sends by itself, so "show me
 * the email ones" is the difference between clearing the queue and scrolling
 * past cards that were only ever going to be a link to open somewhere else.
 */
describe('filtering the approval queue by channel', () => {
  test('email narrows to the cards that can actually send', async () => {
    const { app, db } = await harness('channel-email');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);
    await add(db, 'rec_follow', 'follow', 'github', false);
    await add(db, 'rec_email_drafted', 'send_email', 'email', true);

    const email = await queue(app, 'all', 'email');
    const ids = email.recommendations.map((r) => r.id);

    expect(ids).toContain('rec_email_drafted');
    expect(ids).not.toContain('rec_research_1');
    expect(ids).not.toContain('rec_follow');
    expect(email.recommendations.every((r) => r.network === 'email')).toBe(true);
  });

  test('social groups the networks you act on by hand', async () => {
    const { app, db } = await harness('channel-social');
    await add(db, 'rec_follow', 'follow', 'github', false);
    await add(db, 'rec_comment', 'comment', 'bluesky', false);
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);

    const social = await queue(app, 'all', 'social');
    const ids = social.recommendations.map((r) => r.id);

    // GitHub is a profile with a person behind it, so it belongs with the
    // networks you open in another tab — not with reading a website.
    expect(ids).toContain('rec_follow');
    expect(ids).toContain('rec_comment');
    expect(ids).not.toContain('rec_research_1');
  });

  test('web is where the research cards land', async () => {
    const { app, db } = await harness('channel-web');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);
    await add(db, 'rec_email_drafted', 'send_email', 'email', true);

    const web = await queue(app, 'all', 'web');
    const ids = web.recommendations.map((r) => r.id);

    expect(ids).toContain('rec_research_1');
    expect(ids).not.toContain('rec_email_drafted');
  });

  /**
   * The counts are the whole point: a queue of 73 research cards and no email
   * should say so on the tab, so "I cannot find anything to send" is answered
   * by a zero rather than by scrolling.
   */
  test('the channel counts cover every pending row exactly once', async () => {
    const { app, db } = await harness('channel-counts');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);
    await add(db, 'rec_research_2', 'refresh_research', 'website', false);
    await add(db, 'rec_follow', 'follow', 'github', false);
    await add(db, 'rec_email_drafted', 'send_email', 'email', true);

    const { counts } = await queue(app, 'all');

    expect(counts.channels.web).toBe(2);
    // The seeded fixture contributes a `reply` on X, which is social too.
    expect(counts.channels.social).toBe(2);
    expect(counts.channels.email).toBeGreaterThanOrEqual(1);
    expect(counts.channels.all).toBe(
      counts.channels.email + counts.channels.social + counts.channels.web,
    );

    // Both axes describe the same set, counted two ways.
    expect(counts.channels.all).toBe(counts.buckets.all);
  });

  test('the two axes narrow independently', async () => {
    const { app, db } = await harness('channel-and-bucket');
    await add(db, 'rec_email_undrafted', 'send_email', 'email', false);
    await add(db, 'rec_email_drafted', 'send_email', 'email', true);
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);

    const readyEmail = await queue(app, 'ready', 'email');
    const ids = readyEmail.recommendations.map((r) => r.id);

    expect(ids).toContain('rec_email_drafted');
    expect(ids).not.toContain('rec_email_undrafted');
    expect(ids).not.toContain('rec_research_1');
  });

  test('an unknown channel shows the queue rather than failing', async () => {
    const { app, db } = await harness('channel-unknown');
    await add(db, 'rec_research_1', 'refresh_research', 'website', false);

    const body = await queue(app, 'all', 'carrier-pigeon');
    expect(body.channel).toBe('all');
    expect(body.recommendations.map((r) => r.id)).toContain('rec_research_1');
  });
});
