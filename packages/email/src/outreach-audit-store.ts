import {
  PostgresEmailAuditStore,
  type EmailAuditStore,
  type EmailSqlExecutor,
} from '@profullstack/email-queue';

export const EMAIL_QUEUE_APPLICATION_ID = 'outreachgraph';

export interface EmailAttempt {
  readonly id: string;
  readonly status: string;
  readonly sender: string;
  readonly recipient: string;
  readonly error: string | null;
  readonly provider_message_id: string | null;
  readonly quota_deferred: boolean;
}

export interface OutreachEmailAuditStore extends EmailAuditStore {
  findAttempt(tenantId: string, key: string): Promise<EmailAttempt | undefined>;
}

export class PostgresOutreachEmailAuditStore
  extends PostgresEmailAuditStore
  implements OutreachEmailAuditStore
{
  constructor(private readonly executor: EmailSqlExecutor) {
    super(executor);
  }

  async findAttempt(tenantId: string, key: string): Promise<EmailAttempt | undefined> {
    const result = await this.executor.query(
      `SELECT m.id, m.status, m.sender, m.recipient, m.error, m.provider_message_id,
              COALESCE(m.status = 'DEFERRED'
                AND m.error LIKE 'Email budget exhausted in % scope.'
                AND m.provider_message_id IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM email_queue_events e
                   WHERE e.message_id = m.id
                     AND (e.status NOT IN ('CREATED', 'VALIDATED', 'DEFERRED')
                       OR (e.status = 'DEFERRED' AND e.error IS NULL))
                ), false) AS quota_deferred
         FROM email_queue_messages m
        WHERE m.application_id = $1 AND COALESCE(m.tenant_id, '') = $2 AND m.idempotency_key = $3`,
      [EMAIL_QUEUE_APPLICATION_ID, tenantId, key],
    );
    return result.rows[0] as EmailAttempt | undefined;
  }
}
