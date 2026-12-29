import { redirect } from 'next/navigation';
import { CreditPacks } from '../../../components/credit-packs';
import { PlanBilling } from '../../../components/plan-billing';
import { RedeemCode } from '../../../components/redeem-code';
import { TeamInboxBilling } from '../../../components/team-inbox-billing';
import {
  ApiUnavailableError,
  NotAuthenticatedError,
  fetchBilling,
  fetchTeamInboxBilling,
  type BillingView,
  type TeamInboxBillingView,
} from '../../../lib/api';
import { billingSignInHref } from '../../../lib/plan-billing';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Billing · OutreachGraph' };

/**
 * The plan, what is left of it, and how to buy more.
 *
 * Its own page rather than a section of Settings, because it is the answer to
 * a question the product previously had no answer to at all: the approval
 * queue could refuse every card with "the campaign budget is exhausted" and
 * offer nowhere to go about it. A refusal with no remedy reads as a bug.
 */
export default async function BillingPage({
  searchParams,
}: {
  searchParams: Promise<{
    teamInboxPurchase?: string;
    plan?: string | string[];
    planPurchase?: string | string[];
  }>;
}) {
  // `plan` is the plan the public pricing page sent this visitor to buy, and
  // `planPurchase` is a payment they are coming back from. Both are only
  // looked up in what the API returns for this account.
  const { teamInboxPurchase, plan, planPurchase } = await searchParams;
  let billing: BillingView | undefined;
  let teamInbox: TeamInboxBillingView | undefined;
  let offline = false;

  try {
    [billing, teamInbox] = await Promise.all([
      fetchBilling(),
      fetchTeamInboxBilling(teamInboxPurchase),
    ]);
  } catch (error) {
    // Back here after sign-in, with the plan still selected.
    if (error instanceof NotAuthenticatedError) redirect(billingSignInHref(plan));
    if (error instanceof ApiUnavailableError) offline = true;
    else throw error;
  }

  return (
    <div className="pt-4">
      <header className="mb-4">
        <h1 className="text-xl font-semibold">Billing</h1>
        <p className="text-ink-muted text-sm">
          What your plan covers, and what to do when it runs out.
        </p>
        <p className="text-ink-muted text-sm">
          Deposit $99 in your CoinPay wallet and get a free month:{' '}
          <a className="underline" href="https://coinpayportal.com/pass">
            CoinPay Pass
          </a>
        </p>
      </header>

      {offline || !billing ? (
        <p className="border-border text-ink-muted rounded-2xl border border-dashed p-8 text-center text-sm">
          Waiting for the API.
        </p>
      ) : (
        <>
          <PlanBilling billing={billing} plan={plan} planPurchase={planPurchase} />
          {teamInbox ? <TeamInboxBilling billing={teamInbox} /> : null}
          <CreditPacks initial={billing} />
          <RedeemCode />
        </>
      )}
    </div>
  );
}
