'use client';

import { useState } from 'react';

/**
 * Starts the payment for one plan term.
 *
 * Posts to the same route the credit packs use (`POST /api/v1/billing/checkout`,
 * here with a `planId`) and sends the browser to the hosted CoinPay page it
 * answers with. The price is not sent: the API reads it from the plan table.
 * Nothing changes on the account until CoinPay confirms the payment.
 */
export function PlanPayButton({ planId, label }: { planId: string; label: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function pay() {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/v1/billing/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ planId }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        paymentUrl?: string;
        error?: { message?: string };
      };
      if (!response.ok || !result.paymentUrl) {
        setError(result.error?.message ?? 'Could not open checkout.');
        setBusy(false);
        return;
      }
      // Left busy on purpose: the page is on its way to CoinPay.
      window.location.assign(result.paymentUrl);
    } catch {
      setError('Could not reach checkout. Try again.');
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        data-pay-plan={planId}
        disabled={busy}
        onClick={() => void pay()}
        className="bg-accent rounded-xl px-4 py-3 text-sm font-medium text-white disabled:opacity-60"
      >
        {busy ? 'Opening CoinPay…' : label}
      </button>
      {error ? (
        <p role="alert" className="text-hot mt-2 text-sm">
          {error}
        </p>
      ) : null}
    </>
  );
}
