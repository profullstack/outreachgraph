import { mailerErrorCode } from './mailer';

export const OUTREACH_MONTHLY_EMAIL_LIMIT = 20_000;
export const MONTHLY_OUTREACH_BUDGET_CODE = 'MONTHLY_QUOTA_EXHAUSTED';
export const MONTHLY_OUTREACH_BUDGET_MESSAGE =
  'OutreachGraph has reached its monthly email budget. Next window starts ';

export function outreachBudgetMonth(at: Date = new Date()): { start: string; reset: string } {
  const year = at.getUTCFullYear();
  const month = at.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1)).toISOString(),
    reset: new Date(Date.UTC(year, month + 1, 1)).toISOString(),
  };
}

export function monthlyOutreachRetryAt(error: unknown): string | undefined {
  if (mailerErrorCode(error) !== MONTHLY_OUTREACH_BUDGET_CODE) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  const date = message.slice(message.lastIndexOf(' ') + 1);
  return Number.isFinite(Date.parse(date)) ? date : undefined;
}
