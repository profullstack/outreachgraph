import Link from 'next/link';
import { cookies } from 'next/headers';
import { PricingPlans } from '../../../components/pricing-plans';
import { SiteFooter } from '../../../components/site-footer';
import { SUPPORT_EMAIL, pricingDescription, pricingPlans } from '../../../lib/pricing';

export const metadata = {
  title: 'Pricing · OutreachGraph',
  description: pricingDescription(),
};

/**
 * The public pricing page: every plan, its monthly price and what it covers.
 *
 * In the marketing group, so it needs no session. The cards are rendered on
 * the server from `PLANS` in `@outreachgraph/domain`, the table the meter
 * reads, so the page cannot quote a price the product does not use.
 *
 * The session cookie is read only to choose where the buttons point: a visitor
 * with no session goes through sign-in first and comes back to billing. As on
 * the landing page it is a presence check, and nothing is trusted from it.
 */
export default async function PricingPage() {
  const jar = await cookies();
  const signedIn = Boolean(jar.get('og_session'));
  const plans = pricingPlans(signedIn);

  return (
    <>
      <div className="mx-auto w-full max-w-5xl px-5 py-8 sm:px-8 sm:py-12">
        <nav className="mb-10 flex items-center justify-between">
          <Link href="/" className="text-sm font-semibold">
            OutreachGraph
          </Link>
          {signedIn ? (
            <Link href="/inbox" className="border-border rounded-xl border px-4 py-2 text-sm">
              Open the app
            </Link>
          ) : (
            <Link href="/login" className="border-border rounded-xl border px-4 py-2 text-sm">
              Sign in
            </Link>
          )}
        </nav>

        <header className="mb-8">
          <p className="text-ink-muted font-mono text-[11px] tracking-[0.14em] uppercase">
            Pricing
          </p>
          <h1 className="mt-2 text-3xl leading-tight font-semibold tracking-[-0.03em]">
            Plans and prices
          </h1>
          <p className="text-ink-muted mt-3 max-w-xl text-base leading-relaxed">
            A plan sets how many unique prospects you can contact and how many research answers you
            can run in a calendar month. Prices are in US dollars per month.
          </p>
        </header>

        <PricingPlans plans={plans} />

        <div className="text-ink-muted mt-8 max-w-xl text-sm leading-relaxed">
          <p>
            A prospect counts once in a calendar month, however many messages they receive.
            Allowances reset on the first day of each month (UTC).
          </p>
          <p className="mt-3">
            Questions about a plan? Email{' '}
            <a className="text-accent underline" href={`mailto:${SUPPORT_EMAIL}`}>
              {SUPPORT_EMAIL}
            </a>
            .
          </p>
        </div>
      </div>

      <SiteFooter />
    </>
  );
}
