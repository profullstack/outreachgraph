import { afterEach, describe, expect, test } from 'bun:test';
import {
  OUTREACH_DAILY_EMAIL_LIMIT,
  type Mailer,
  type Message,
  type SendResult,
} from '@outreachgraph/email';
import { seedDatabase, SEED, type SeededDatabase } from '../../../apps/api/src/test-seed';
import { mailerForSend } from './email-account';

let seeded: SeededDatabase | undefined;

afterEach(() => {
  seeded?.cleanup();
  seeded = undefined;
});

const platform: Mailer = {
  async send(_message: Message): Promise<SendResult> {
    return { messageId: 'm' } as SendResult;
  },
} as Mailer;

async function sentToday(count: number, at: Date): Promise<void> {
  const stamp = at.toISOString();
  await seeded!.db.execute({
    sql: `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
          INSERT INTO actions (id, workspace_id, recommendation_id, person_id, kind, network,
                               mode, status, created_at, executed_at)
          SELECT 'act_c' || i, ?, ?, ?, 'send_email', 'email', 'customer_managed',
                 'completed', ?, ? FROM n`,
    args: [count, SEED.workspaceId, SEED.recommendationId, SEED.personId, stamp, stamp],
  });
}

describe('the workspace email ceiling', () => {
  test('is twenty thousand a day', () => {
    expect(OUTREACH_DAILY_EMAIL_LIMIT).toBe(20_000);
  });

  test('sends below the ceiling', async () => {
    seeded = await seedDatabase('email-ceiling-below');
    const at = new Date('2026-10-26T15:00:00.000Z');
    await sentToday(OUTREACH_DAILY_EMAIL_LIMIT - 1, at);

    const mailbox = await mailerForSend(seeded.db, SEED.workspaceId, {
      encryptionKey: undefined,
      fallback: platform,
      at,
    });
    expect(mailbox.kind).toBe('ready');
  });

  test('defers to the next UTC day once the ceiling is reached', async () => {
    seeded = await seedDatabase('email-ceiling-at');
    const at = new Date('2026-10-26T15:00:00.000Z');
    await sentToday(OUTREACH_DAILY_EMAIL_LIMIT, at);

    const mailbox = await mailerForSend(seeded.db, SEED.workspaceId, {
      encryptionKey: undefined,
      fallback: platform,
      at,
    });
    expect(mailbox.kind).toBe('deferred');
    if (mailbox.kind !== 'deferred') return;
    expect(mailbox.code).toBe('workspace_ceiling');
    expect(mailbox.retryAt).toBe('2026-10-27T00:00:00.000Z');
  });
});
