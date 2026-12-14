import { expect, test } from 'bun:test';
import { SQL } from 'bun';
import type { EmailAuditRecord } from '@profullstack/email-queue';
import {
  EMAIL_QUEUE_APPLICATION_ID,
  PostgresOutreachEmailAuditStore,
} from './outreach-audit-store';

const url = process.env.TEST_DATABASE_URL;

test.skipIf(!url)(
  'Postgres identifies only pre-enqueue quota refusals as safe to replace',
  async () => {
    const db = new SQL(url!);
    const session = await db.reserve();
    try {
      await session.unsafe('SET search_path TO pg_temp');
      const audit = new PostgresOutreachEmailAuditStore({
        async query(text, params = []) {
          return { rows: await session.unsafe(text, params) };
        },
      });
      await audit.migrate();

      const quotaError = { error: 'Email budget exhausted in recipient-domain scope.' };
      const old: EmailAuditRecord = {
        id: 'old-route',
        applicationId: EMAIL_QUEUE_APPLICATION_ID,
        tenantId: 'workspace-a',
        provider: 'smtp',
        transport: 'smtp',
        sender: 'outreach@example.com',
        recipient: 'test@example.com',
        status: 'CREATED',
        idempotencyKey: 'stable-key',
      };
      await audit.create(old);
      await audit.transition(old.id, 'DEFERRED', quotaError);

      expect(await audit.findAttempt('workspace-b', 'stable-key')).toBeUndefined();
      expect(await audit.findAttempt('workspace-a', 'stable-key')).toMatchObject({
        id: old.id,
        status: 'DEFERRED',
        quota_deferred: true,
      });
      await expect(audit.create({ ...old, id: 'new-route' })).rejects.toThrow(
        'email_queue_messages_idempotency_idx',
      );

      await audit.transition(old.id, 'PROCESSING');
      await audit.transition(old.id, 'DEFERRED', quotaError);
      expect(await audit.findAttempt('workspace-a', 'stable-key')).toMatchObject({
        quota_deferred: false,
      });
    } finally {
      session.release();
      await db.close();
    }
  },
);
