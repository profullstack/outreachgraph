/**
 * An in-memory `EmailAuditStore` for tests.
 *
 * Production uses `PostgresEmailAuditStore`; the suite runs on SQLite, so the
 * queue tests keep the audit in a map with the same semantics (insert-once by
 * id, provider-agnostic suppression keyed by the normalized address).
 */

import {
  normalizeRecipient,
  type EmailAuditEvent,
  type EmailAuditRecord,
  type SuppressionEntry,
  type SuppressionRecord,
} from '@profullstack/email-queue';
import {
  EMAIL_QUEUE_APPLICATION_ID,
  type EmailAttempt,
  type OutreachEmailAuditStore,
} from './outreach-audit-store';
import { MONTHLY_OUTREACH_BUDGET_MESSAGE, OUTREACH_MONTHLY_EMAIL_LIMIT } from './monthly-budget';

export class MemoryEmailAuditStore implements OutreachEmailAuditStore {
  readonly rows = new Map<string, Record<string, unknown>>();
  readonly suppressions = new Map<string, SuppressionRecord>();
  readonly monthlyUsage = new Map<string, number>();

  async migrate(): Promise<void> {}

  async monthlyBudgetUsed(month: string): Promise<number> {
    return this.monthlyUsage.get(month) ?? 0;
  }

  async reserveMonthlySend(month: string): Promise<boolean> {
    const used = this.monthlyUsage.get(month) ?? 0;
    if (used >= OUTREACH_MONTHLY_EMAIL_LIMIT) return false;
    this.monthlyUsage.set(month, used + 1);
    return true;
  }

  async refundMonthlySend(month: string): Promise<void> {
    this.monthlyUsage.set(month, Math.max(0, (this.monthlyUsage.get(month) ?? 0) - 1));
  }

  async create(record: EmailAuditRecord): Promise<void> {
    if (this.rows.has(record.id)) return;
    if (
      record.applicationId === EMAIL_QUEUE_APPLICATION_ID &&
      record.idempotencyKey &&
      this.#attempt(record.tenantId ?? '', record.idempotencyKey)
    ) {
      throw Object.assign(new Error('Duplicate email attempt'), {
        code: '23505',
        constraint: 'email_queue_messages_idempotency_idx',
      });
    }
    this.rows.set(record.id, {
      id: record.id,
      status: record.status,
      sender: record.sender,
      recipient: record.recipient,
      application_id: record.applicationId,
      idempotency_key: record.idempotencyKey ?? null,
      tenant_id: record.tenantId ?? null,
      error: record.error ?? null,
      provider_message_id: record.providerMessageId ?? null,
      quota_deferred: false,
    });
  }

  async transition(
    id: string,
    status: EmailAuditRecord['status'],
    details: { providerMessageId?: string; rfcMessageId?: string; error?: string } = {},
  ): Promise<void> {
    const row = this.rows.get(id);
    if (!row) return;
    if (status === 'QUEUED' || status === 'PROCESSING') row.was_queued = true;
    row.status = status;
    row.error = details.error ?? null;
    if (details.providerMessageId) row.provider_message_id = details.providerMessageId;
    row.quota_deferred =
      !row.provider_message_id &&
      ((!row.was_queued &&
        status === 'DEFERRED' &&
        /^Email budget exhausted in .+ scope\.$/.test(details.error ?? '')) ||
        (status === 'FAILED' && details.error?.startsWith(MONTHLY_OUTREACH_BUDGET_MESSAGE)));
  }

  async get(id: string): Promise<Record<string, unknown> | undefined> {
    const row = this.rows.get(id);
    return row ? { ...row } : undefined;
  }

  async findAttempt(tenantId: string, key: string): Promise<EmailAttempt | undefined> {
    return this.#attempt(tenantId, key);
  }

  #attempt(tenantId: string, key: string): EmailAttempt | undefined {
    const row = Array.from(this.rows.values()).find(
      (entry) =>
        entry.application_id === EMAIL_QUEUE_APPLICATION_ID &&
        (entry.tenant_id ?? '') === tenantId &&
        entry.idempotency_key === key,
    );
    return row ? ({ ...row } as unknown as EmailAttempt) : undefined;
  }

  async ingestProviderEvent(_event: EmailAuditEvent): Promise<boolean> {
    return true;
  }

  async suppress(entry: SuppressionEntry): Promise<void> {
    const key = normalizeRecipient(entry.recipient);
    if (!this.suppressions.has(key)) {
      this.suppressions.set(key, { recipient: key, reason: entry.reason, source: entry.source });
    }
  }

  async getSuppression(recipient: string): Promise<SuppressionRecord | undefined> {
    return this.suppressions.get(normalizeRecipient(recipient));
  }
}
