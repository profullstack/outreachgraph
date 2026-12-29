import type { BillingView } from '../lib/api';
import {
  planEffect,
  planPayLabel,
  planReturnNotice,
  selectedPlanOffer,
  utcDay,
} from '../lib/plan-billing';
import { SUPPORT_EMAIL } from '../lib/pricing';
import { PlanPayButton } from './plan-pay-button';

type QueryValue = string | string[] | undefined;

/**
 * The plan on the billing page: what the account is on, until when, and how
 * to pay for a term.
 *
 * `/billing?plan=solo` (where the public pricing page sends people) selects a
 * plan and shows its pay button. The plans, their prices and what a payment
 * would do to this account come from the API; an unknown `plan` selects
 * nothing. Coming back from CoinPay (`?planPurchase=<id>`) shows where that
 * payment stands.
 *
 * A plan is one payment for a fixed number of days. Nothing renews by itself,
 * and the page says so before the button rather than after it.
 */
export function PlanBilling({
  billing,
  plan,
  planPurchase,
}: {
  billing: BillingView;
  plan?: QueryValue;
  planPurchase?: QueryValue;
}) {
  const offers = billing.planOffers;
  const selected = selectedPlanOffer(offers, plan);
  const notice = planReturnNotice(billing.planPurchases, offers, planPurchase, SUPPORT_EMAIL);
  const paidUntil = utcDay(billing.plan.paidUntil);
  const termDays = offers[0]?.termDays;
  // Payments that are neither applied nor over: still open, or held for a person.
  const open = billing.planPurchases.filter((purchase) =>
    ['pending', 'detected', 'needs_review'].includes(purchase.status),
  );

  return (
    <section id="plan" className="border-border bg-surface-raised mb-4 rounded-2xl border p-4">
      <h2 className="font-medium">Plan</h2>

      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-ink-muted text-xs">Current plan</dt>
          <dd className="font-medium" data-current-plan={billing.plan.id}>
            {billing.plan.name}
          </dd>
        </div>
        <div>
          <dt className="text-ink-muted text-xs">Paid until</dt>
          <dd className="font-medium" data-paid-until={paidUntil}>
            {paidUntil ? (
              <>
                <time dateTime={billing.plan.paidUntil ?? undefined}>{paidUntil}</time> (UTC)
              </>
            ) : (
              'No paid term'
            )}
          </dd>
        </div>
      </dl>

      {termDays ? (
        <p className="text-ink-muted mt-3 text-sm">
          A plan is one payment for {termDays} days. Nothing renews on its own and no payment method
          is stored. When the term ends the account goes back to Free unless you pay again.
        </p>
      ) : null}

      {notice ? (
        <p
          role="status"
          data-plan-notice={notice.tone}
          className={`border-border mt-3 rounded-xl border border-dashed p-3 text-sm ${
            notice.tone === 'good' ? 'text-good' : notice.tone === 'problem' ? 'text-hot' : ''
          }`}
        >
          {notice.text}
        </p>
      ) : null}

      {selected ? (
        <div data-selected-plan={selected.id} className="border-border mt-4 rounded-xl border p-3">
          <h3 className="text-sm font-medium">
            {selected.name}: ${selected.priceUsd.toLocaleString('en-US')} for {selected.termDays}{' '}
            days
          </h3>
          <p className="text-ink-muted mt-1 text-xs">
            Up to {selected.prospectsPerMonth.toLocaleString('en-US')} unique prospects contacted
            and {selected.gridCellsPerMonth.toLocaleString('en-US')} research answers per calendar
            month.
          </p>
          <p className="mt-2 text-sm">{planEffect(selected, billing.plan)}</p>

          {selected.change === 'closed' ? null : billing.canBuyPlan ? (
            <div className="mt-3">
              <PlanPayButton planId={selected.id} label={planPayLabel(selected)} />
              <p className="text-ink-muted mt-2 text-xs">
                Prices are in US dollars. Pay with any major coin or PayPal on the CoinPay checkout
                page. It does not renew by itself.
              </p>
            </div>
          ) : (
            <p className="text-ink-muted mt-3 text-sm">
              {billing.canPurchase
                ? 'Only an owner or admin can buy a plan.'
                : 'This deployment has no payment credentials configured, so plans are not for sale here.'}
            </p>
          )}
        </div>
      ) : null}

      {offers.length > 0 ? (
        <ul className="mt-4 flex flex-col gap-2">
          {offers.map((offer) => (
            <li
              key={offer.id}
              className="border-border flex items-center justify-between rounded-xl border p-3"
            >
              <div>
                <div className="text-sm font-medium">{offer.name}</div>
                <div className="text-ink-muted text-xs">
                  ${offer.priceUsd.toLocaleString('en-US')} for {offer.termDays} days ·{' '}
                  {offer.prospectsPerMonth.toLocaleString('en-US')} prospects a month
                </div>
              </div>
              {selected?.id === offer.id ? (
                <span className="text-ink-muted text-xs">Selected</span>
              ) : (
                <a
                  href={`/billing?plan=${encodeURIComponent(offer.id)}#plan`}
                  data-choose-plan={offer.id}
                  className="border-border inline-flex min-h-11 items-center rounded-xl border px-3 py-2 text-sm font-medium"
                >
                  Choose
                </a>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      <p className="text-ink-muted mt-3 text-xs">
        For the Team plan, email{' '}
        <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>
          {SUPPORT_EMAIL}
        </a>
        .
      </p>

      {open.length > 0 ? (
        <div className="mt-4">
          <h3 className="text-ink-muted text-xs">Plan payments not applied</h3>
          <ul className="divide-border mt-1 divide-y text-sm">
            {open.map((purchase) => (
              <li key={purchase.id} className="flex items-center justify-between py-2">
                <span>
                  {offers.find((offer) => offer.id === purchase.plan_id)?.name ?? purchase.plan_id}
                  <span className="text-ink-muted"> · ${purchase.amount_usd}</span>
                </span>
                <span className="text-ink-muted text-xs">
                  {purchase.status === 'needs_review' ? 'needs review' : purchase.status}
                  {/* A pending payment keeps its link, so closing the tab
                      mid-checkout is recoverable rather than a lost payment. */}
                  {purchase.status === 'pending' && purchase.payment_url ? (
                    <>
                      {' · '}
                      <a href={purchase.payment_url} className="underline">
                        finish
                      </a>
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
