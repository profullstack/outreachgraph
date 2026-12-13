'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { TeamInboxBillingView } from '../lib/api';

export function TeamInboxBilling({ billing }: { billing: TeamInboxBillingView }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function openCheckout() {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/v1/billing/team-inbox/checkout', {
        method: 'POST',
        cache: 'no-store',
      });
      const result = (await response.json()) as {
        paymentUrl?: string;
        error?: { message?: string };
      };
      if (!response.ok || !result.paymentUrl) {
        setError(result.error?.message ?? 'Could not open checkout.');
        return;
      }
      window.location.assign(result.paymentUrl);
    } catch {
      setError('Could not reach checkout. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      id="team-inbox"
      className="border-border bg-surface-raised mb-4 rounded-2xl border p-4"
    >
      <h2 className="font-semibold">Team Inbox</h2>
      <p className="text-ink-muted mt-1 text-sm">
        Assign conversations, set deadlines, and work through overdue follow-ups together.
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        {billing.included ? (
          <p className="text-ink-muted text-sm">Included in your plan.</p>
        ) : billing.active && billing.paidUntil ? (
          <p className="text-ink-muted text-sm">
            Access ends <time dateTime={billing.paidUntil}>{billing.paidUntil.slice(0, 10)}</time>{' '}
            (UTC).
          </p>
        ) : null}
        {billing.active ? (
          <Link className="text-accent text-sm underline" href="/inbox">
            Open inbox
          </Link>
        ) : null}
        {billing.returnStatus === 'pending' ? (
          <>
            <p role="status" className="text-ink-muted text-sm">
              Waiting for CoinPay to confirm your payment.
            </p>
            <button
              type="button"
              onClick={() => router.refresh()}
              className="text-accent underline"
            >
              Check payment
            </button>
          </>
        ) : null}
        {billing.returnStatus === 'expired' ? (
          <p role="status" className="text-ink-muted text-sm">
            This checkout expired. You can open a new one below.
          </p>
        ) : null}
      </div>

      {billing.canPurchase && billing.returnStatus !== 'pending' ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void openCheckout()}
            className="bg-accent rounded-xl px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
          >
            {busy
              ? 'Opening CoinPay…'
              : `${billing.active ? 'Extend' : 'Buy'} ${billing.days} days · $${billing.priceUsd}`}
          </button>
          <p className="text-ink-muted text-xs">One payment per workspace. No automatic renewal.</p>
        </div>
      ) : !billing.active && billing.returnStatus !== 'pending' ? (
        <p className="text-ink-muted mt-3 text-sm">
          Team Inbox is available through your workspace owner or admin.
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-hot mt-2 text-sm">
          {error}
        </p>
      ) : null}
    </section>
  );
}
