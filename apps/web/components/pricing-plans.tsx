import { SUPPORT_EMAIL, type PricingPlan } from '../lib/pricing';

/**
 * The plan cards on the public pricing page.
 *
 * A server component with plain anchors and no state, so the names, prices and
 * buttons are in the HTML the server sends. The rows come from
 * `pricingPlans()`, which reads the plan table in `@outreachgraph/domain`.
 */
export function PricingPlans({ plans }: { plans: readonly PricingPlan[] }) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {plans.map((plan) => (
        <li
          key={plan.id}
          data-plan={plan.id}
          className="border-border bg-surface-raised flex flex-col rounded-2xl border p-5"
        >
          <h2 className="text-[15px] font-semibold">{plan.name}</h2>

          <p className="mt-3 flex flex-wrap items-baseline gap-x-2">
            <span className="text-[30px] leading-tight font-semibold tracking-[-0.03em]">
              {plan.price}
            </span>
            <span className="text-ink-muted text-sm">{plan.priceNote}</span>
          </p>

          <ul className="mt-5 flex flex-1 flex-col gap-2 text-[13.5px] leading-relaxed">
            {plan.includes.map((line) => (
              <li key={line.text} className={line.included ? undefined : 'text-ink-muted'}>
                {line.text}
              </li>
            ))}
          </ul>

          <a
            href={plan.cta.href}
            data-cta={plan.cta.kind}
            className={
              plan.cta.kind === 'buy'
                ? 'bg-accent mt-6 flex min-h-11 items-center justify-center rounded-xl px-4 py-3 text-sm font-medium text-white'
                : 'border-border mt-6 flex min-h-11 items-center justify-center rounded-xl border px-4 py-3 text-sm font-medium'
            }
          >
            {plan.cta.label}
          </a>

          {plan.cta.kind === 'contact' ? (
            <p className="text-ink-muted mt-2 text-center text-xs break-all">{SUPPORT_EMAIL}</p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
