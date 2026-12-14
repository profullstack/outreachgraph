import {
  PostgresEmailAuditStore,
  type EmailAuditStore,
  type EmailSqlExecutor,
} from '@profullstack/email-queue';
import {
  MONTHLY_OUTREACH_BUDGET_MESSAGE,
  OUTREACH_MONTHLY_EMAIL_LIMIT,
  outreachBudgetMonth,
} from './monthly-budget';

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
  monthlyBudgetUsed(month: string): Promise<number>;
  reserveMonthlySend(month: string): Promise<boolean>;
  refundMonthlySend(month: string): Promise<void>;
}

export class PostgresOutreachEmailAuditStore
  extends PostgresEmailAuditStore
  implements OutreachEmailAuditStore
{
  constructor(private readonly executor: EmailSqlExecutor) {
    super(executor);
  }

  override async migrate(): Promise<void> {
    await super.migrate();
    await this.executor.query(`CREATE TABLE IF NOT EXISTS outreach_email_monthly_usage (
      month_started_at TIMESTAMPTZ PRIMARY KEY,
      used INTEGER NOT NULL CHECK (used >= 0)
    )`);
    // Apply the cap to the current month on the first deployment, including
    // earlier acceptances and any send that may have reached the provider.
    await this.executor.query(
      `INSERT INTO outreach_email_monthly_usage (month_started_at, used)
       SELECT $1, COUNT(*) FROM email_queue_messages
       WHERE application_id = $2 AND transport = 'smtp'
         AND idempotency_key LIKE 'outreach:%' AND created_at >= $1
         AND status IN ('PROCESSING', 'PROVIDER_ACCEPTED', 'SENT', 'DELIVERED',
                        'DELIVERY_DELAYED', 'BOUNCED', 'COMPLAINED', 'UNKNOWN')
       ON CONFLICT (month_started_at) DO NOTHING`,
      [outreachBudgetMonth().start, EMAIL_QUEUE_APPLICATION_ID],
    );
  }

  async monthlyBudgetUsed(month: string): Promise<number> {
    const result = await this.executor.query(
      'SELECT used FROM outreach_email_monthly_usage WHERE month_started_at = $1',
      [month],
    );
    return Number(result.rows[0]?.used ?? 0);
  }

  async reserveMonthlySend(month: string): Promise<boolean> {
    const result = await this.executor.query(
      `INSERT INTO outreach_email_monthly_usage (month_started_at, used) VALUES ($1, 1)
       ON CONFLICT (month_started_at) DO UPDATE
       SET used = outreach_email_monthly_usage.used + 1
       WHERE outreach_email_monthly_usage.used < $2
       RETURNING used`,
      [month, OUTREACH_MONTHLY_EMAIL_LIMIT],
    );
    return result.rows.length > 0;
  }

  async refundMonthlySend(month: string): Promise<void> {
    await this.executor.query(
      'UPDATE outreach_email_monthly_usage SET used = used - 1 WHERE month_started_at = $1 AND used > 0',
      [month],
    );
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
                ), false) OR COALESCE(
                  m.status = 'FAILED' AND m.error LIKE $4 AND m.provider_message_id IS NULL,
                  false
                ) AS quota_deferred
         FROM email_queue_messages m
        WHERE m.application_id = $1 AND COALESCE(m.tenant_id, '') = $2 AND m.idempotency_key = $3`,
      [EMAIL_QUEUE_APPLICATION_ID, tenantId, key, `${MONTHLY_OUTREACH_BUDGET_MESSAGE}%`],
    );
    return result.rows[0] as EmailAttempt | undefined;
  }
}
