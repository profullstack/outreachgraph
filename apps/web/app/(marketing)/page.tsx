import Link from 'next/link';
import { redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import { Footer } from '@profullstack/footer/react';
import Script from 'next/script';
import { BrandLockup, BrandWordmark } from '../../components/brand';
import { fetchRecentPublicConversations, type PublicConversationView } from '../../lib/api';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'OutreachGraph — you don’t need more contacts, you need a reason to talk',
  description:
    'Find high-intent prospects, write evidence-backed outreach, and manage sequences, mailboxes, and replies in one place. Human review by default.',
};

/**
 * The public landing page (PRD §44).
 *
 * The hero is the product's actual output rather than a description of it: an
 * approval card with a real quote, a source link and the recommended action.
 * Everything this product claims — grounded personalisation, a visible reason
 * to reach out, a human in the loop — is legible in that one artifact, and
 * showing it is more convincing than asserting it.
 *
 * Signed-in visitors are sent to their inbox rather than shown marketing. The
 * check is cookie presence only — a cheap test that avoids an API round trip
 * on every visit. A stale cookie simply lands on /today, which redirects to
 * /login itself, so nothing is trusted here beyond routing.
 */
export default async function LandingPage() {
  const jar = await cookies();
  if (jar.get('og_session')) redirect('/inbox');
  const asking = await fetchRecentPublicConversations();

  return (
    <div>
      <SiteNav />
      <Hero />
      <BuyersAskingSection conversations={asking} />
      <BuyerCrewSection />
      <EvidenceSection />
      <CapabilitiesSection />
      <ContentSection />
      <IdeasSection />
      <RefusalSection />
      <TerminalSection />
      <ClosingCta />
      <SiteFooter />
      <Script src="https://crawlproof.com/ad.js" strategy="afterInteractive" />
    </div>
  );
}

/** Content sits on one measure; bands paint full width around it. */
function Band({
  children,
  className = '',
  id,
}: {
  children: React.ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={className}>
      <div className="mx-auto w-full max-w-5xl px-5 sm:px-8">{children}</div>
    </section>
  );
}

function SiteNav() {
  return (
    <Band>
      <nav className="flex items-center justify-between py-5">
        <Link href="/" aria-label="OutreachGraph home">
          <BrandLockup size="md" />
        </Link>
        <Link
          href="/login"
          className="border-border rounded-xl border px-4 py-2.5 text-sm font-medium"
        >
          Sign in
        </Link>
      </nav>
    </Band>
  );
}

function Hero() {
  return (
    <Band className="pt-6 pb-14 sm:pt-10 sm:pb-20">
      <div className="grid items-center gap-10 lg:grid-cols-[1.05fr_1fr] lg:gap-14">
        <div>
          <p className="text-ink-muted font-mono text-[11px] tracking-[0.14em] uppercase">
            Signal-led outreach
          </p>

          <h1 className="mt-4 text-[38px] leading-[1.03] font-semibold tracking-[-0.035em] text-balance sm:text-[52px]">
            You don’t need more contacts. You need a reason to talk.
          </h1>

          <p className="text-ink-muted mt-5 max-w-[30em] text-[17px] leading-relaxed">
            Start with a market or a company website. OutreachGraph finds relevant public signals,
            then keeps research, sequenced drafts, sending accounts and replies together. Every send
            waits for your approval unless you opt into autopilot.
          </p>

          <div className="mt-7 flex flex-col gap-3 sm:flex-row">
            <Link
              href="/login"
              className="bg-accent flex items-center justify-center rounded-xl px-6 py-3.5 text-sm font-medium text-white"
            >
              Find my first prospects
            </Link>
            <Link
              href="/find-buyers"
              className="border-border flex items-center justify-center rounded-xl border px-6 py-3.5 text-sm font-medium"
            >
              See who is asking for what you sell
            </Link>
          </div>

          <p className="text-ink-muted mt-4 text-[13px]">
            Free while in beta · No card · Starts from a website or a keyword
          </p>
        </div>

        <ApprovalCardSample />
      </div>
    </Band>
  );
}

/**
 * A static replica of the real approval card.
 *
 * Deliberately not the live component: this one must render for a logged-out
 * stranger with no workspace, no prospect and no API call.
 */
function ApprovalCardSample() {
  return (
    <div className="border-border bg-surface rounded-2xl border p-5 shadow-[0_18px_50px_rgba(11,15,23,0.09)]">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="truncate text-base font-semibold">Alex Chen</div>
          <div className="text-ink-muted truncate text-[13.5px]">Staff Engineer · Loopwright</div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-accent font-mono text-xl leading-none font-semibold">92</div>
          <div className="text-ink-muted mt-1 text-[10.5px]">opportunity</div>
        </div>
      </div>

      <div className="border-hot/40 bg-hot/5 mt-4 rounded-r-xl border-l-2 px-3.5 py-3">
        <div className="text-hot font-mono text-[11px] tracking-[0.14em] uppercase">Why now</div>
        <p className="mt-2 text-[14.5px] leading-relaxed">
          “Anyone know a good alternative to Stripe for cross-border payouts? Fees are brutal and
          settlement takes days.”
        </p>
        <p className="text-ink-muted mt-2 text-xs">GitHub issue · 3 hours ago · source</p>
      </div>

      <div className="mt-4">
        <div className="text-ink-muted font-mono text-[11px] tracking-[0.14em] uppercase">
          Recommended
        </div>
        <p className="mt-1.5 text-[14.5px] leading-relaxed">
          <span className="font-semibold">Reply in thread</span> — he asked a direct question in
          public and the thread is still open.
        </p>
      </div>

      <div aria-hidden className="mt-5 flex gap-2">
        <div className="bg-accent flex-1 rounded-xl py-2.5 text-center text-[13.5px] font-medium text-white">
          Approve
        </div>
        <div className="border-border flex-1 rounded-xl border py-2.5 text-center text-[13.5px]">
          Edit
        </div>
        <div className="border-border text-ink-muted flex-1 rounded-xl border py-2.5 text-center text-[13.5px]">
          Skip
        </div>
      </div>
    </div>
  );
}

/**
 * Real posts monitors found lately, scored for fit. Where, title, link and
 * score only: never which product it was found for or who wrote it. Hidden
 * when there is nothing recent enough to show.
 */
function BuyersAskingSection({ conversations }: { conversations: PublicConversationView[] }) {
  if (conversations.length === 0) return null;
  return (
    <Band className="bg-surface-raised border-border border-t py-16 sm:py-20">
      <h2 className="text-[28px] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[34px]">
        Someone is asking for your product right now.
      </h2>
      <p className="text-ink-muted mt-4 max-w-[42em] text-[17px] leading-relaxed">
        Posts our monitors found in the last three weeks, each scored against the product it was
        found for. The only question is who answers first.
      </p>
      <ul className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {conversations.map((c) => (
          <li key={c.url} className="border-border bg-surface rounded-2xl border p-5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-ink-muted font-mono">{c.where}</span>
              <span className="text-good font-mono">fit {c.fit}</span>
            </div>
            <a
              href={c.url}
              target="_blank"
              rel="noopener nofollow"
              className="mt-2 block text-[15px] leading-snug font-semibold hover:underline"
            >
              {c.title}
            </a>
          </li>
        ))}
      </ul>
      <p className="mt-6">
        <Link href="/find-buyers" className="text-accent text-sm font-medium underline">
          Paste your site and see yours, free →
        </Link>
      </p>
    </Band>
  );
}

/**
 * Buyer leads as four stages that hand work to each other. Every line is
 * something that runs today; posting to a community stays with a person.
 */
function BuyerCrewSection() {
  const stages = [
    [
      'Find',
      'Reads Reddit, Hacker News, Bluesky and the web every few hours for the words your buyers use, then scores each post for buying intent against your product. Vendors, job posts and self-promotion score near zero.',
    ],
    [
      'Draft',
      'Answers the question before it names you, discloses that you work on it, and follows each community’s link rules: strict subreddits get a reply with no link at all.',
    ],
    [
      'Send',
      'You post replies from your own account; cold email goes out from your own mailboxes with approval or on autopilot, paced and capped, pausing itself on bounces.',
    ],
    [
      'Measure',
      'Every product link in a reply carries its own tag. A one-line pixel on your site traces it to the visit, the signup and the sale, and your analytics see the UTM tags too.',
    ],
  ];
  return (
    <Band className="py-16 sm:py-20">
      <h2 className="text-[28px] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[34px]">
        From the post to the sale, without someone checking Reddit.
      </h2>
      <ol className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {stages.map(([title, detail], index) => (
          <li key={title} className="border-border bg-surface-raised rounded-2xl border p-5">
            <div className="text-ink-muted font-mono text-xs">0{index + 1}</div>
            <div className="mt-1 text-[15px] font-semibold">{title}</div>
            <p className="text-ink-muted mt-1.5 text-[13.5px] leading-relaxed">{detail}</p>
          </li>
        ))}
      </ol>
    </Band>
  );
}

function EvidenceSection() {
  const identities = [
    ['website', '1.00', 'Named on the company page you started from.'],
    ['github', '0.96', 'Linked from that same page, and the bio matches.'],
    ['x', '0.92', 'Listed in his own GitHub profile field.'],
  ];

  return (
    <Band className="bg-surface-raised border-border border-t py-16 sm:py-20">
      <h2 className="text-[28px] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[34px]">
        Every claim traces back to something they published.
      </h2>
      <p className="text-ink-muted mt-4 max-w-[42em] text-[17px] leading-relaxed">
        No stored evidence, no claim. If the draft can’t point at a source it isn’t shown — the card
        keeps the prospect and the evidence, and you write the message yourself.
      </p>

      <ul className="mt-8 grid gap-4 sm:grid-cols-3">
        {identities.map(([network, confidence, detail]) => (
          <li key={network} className="border-border bg-surface rounded-2xl border p-5">
            <div className="text-good font-mono text-xs">{confidence}</div>
            <div className="mt-2 text-[15px] font-semibold">{network}</div>
            <p className="text-ink-muted mt-1.5 text-[13.5px] leading-relaxed">{detail}</p>
          </li>
        ))}
      </ul>

      <p className="text-ink-muted mt-6 text-[13.5px]">
        Linked from what he published himself — never from a name match. Two weak observations give
        0.75, not certainty.
      </p>
    </Band>
  );
}

/**
 * What the product runs once a prospect is worth writing to.
 *
 * Every line names something that exists and is switched on or one opt-in
 * away. A sequencer page that lists features it does not have is the fastest
 * way to lose the audience this one is for.
 */
function CapabilitiesSection() {
  const capabilities = [
    [
      'The people who engage with you',
      'Watch your own Bluesky or X account. Whoever follows, likes, reposts or replies becomes a prospect in a campaign, with what they engaged with kept as the reason to write.',
    ],
    [
      'Sequences that branch',
      'Visit, connect with a note, then a DM if they accept or an email if they don’t. Every step can wait on a condition, and a reply ends the plan.',
    ],
    [
      'LinkedIn, through your own session',
      'Connection requests, profile visits, follows, messages and comments, paced and capped under LinkedIn’s own weekly limits. Off until you accept the risk.',
    ],
    [
      'A/B test the angle, not a template',
      'Give a step two or three reasons to write. Each prospect gets one, every message is still written from their own words, and reply rate is reported per arm.',
    ],
    [
      'One inbox, triaged',
      'Replies are labelled interested, question, referral, out of office or unsubscribe. An unsubscribe suppresses at once; a question gets a drafted answer to approve, or send unattended if you allow it.',
    ],
    [
      'More sending accounts, warmed up',
      'Connect several mailboxes and profiles. A conversation stays on the account that started it, new accounts ramp their daily cap, and a bouncing one pauses itself.',
    ],
    [
      'Webhooks, Slack and your CRM',
      'Signed events to Zapier, Make, n8n or your own endpoint, messages in Slack, and replies and approvals written to HubSpot or Pipedrive.',
    ],
  ];

  return (
    <Band className="py-16 sm:py-20">
      <h2 className="text-[28px] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[34px]">
        Then it runs the outreach for you.
      </h2>
      <p className="text-ink-muted mt-4 max-w-[42em] text-[17px] leading-relaxed">
        Email, LinkedIn, Bluesky and X in one plan, with click tracking and optional open tracking.
        Human approval stays the default everywhere.
      </p>

      <ul className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {capabilities.map(([title, detail]) => (
          <li key={title} className="border-border bg-surface-raised rounded-2xl border p-5">
            <div className="text-[15px] font-semibold">{title}</div>
            <p className="text-ink-muted mt-1.5 text-[13.5px] leading-relaxed">{detail}</p>
          </li>
        ))}
      </ul>
    </Band>
  );
}

/**
 * The Idea Generator: what to build before who to sell it to.
 *
 * Same rule as the capabilities above: every line is something a scan does
 * today. The sources named are the defaults it reads.
 */
function IdeasSection() {
  const steps = [
    [
      'People asking for a tool',
      'r/SomebodyMakeThis, r/AppIdeas, r/webapps, Ask HN and r/bootstrapping. "Is there an app that does X" is demand, in the asker’s own words.',
    ],
    [
      'Proof that people pay',
      'Founder case studies from Starter Story, Indieniche, Micro SaaS Idea and Startup Acquisition Stories. "$25K/month Stagetimer app" says a stage timer is a business.',
    ],
    [
      'Who already shipped it',
      'Recent Show HN launches that match an idea count against it. One is a market, four is crowded.',
    ],
  ];

  return (
    <Band id="ideas" className="bg-surface-raised border-border border-t py-16 sm:py-20">
      <h2 className="text-[28px] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[34px]">
        Not sure what to build? It finds ideas people pay for.
      </h2>
      <p className="text-ink-muted mt-4 max-w-[42em] text-[17px] leading-relaxed">
        The Idea Generator reads where people ask for tools and where founders show what sells, then
        scores each idea on demand, proof of payment and competition. Build it hands the winner to
        chovy.com with the requirements filled in.
      </p>

      <ul className="mt-8 grid gap-4 sm:grid-cols-3">
        {steps.map(([title, detail]) => (
          <li key={title} className="border-border bg-surface rounded-2xl border p-5">
            <div className="text-[15px] font-semibold">{title}</div>
            <p className="text-ink-muted mt-1.5 text-[13.5px] leading-relaxed">{detail}</p>
          </li>
        ))}
      </ul>

      <Link
        href="/ideas"
        className="bg-accent mt-7 inline-flex items-center justify-center rounded-xl px-5 py-3 text-sm font-medium text-white"
      >
        Open the Idea Generator
      </Link>
    </Band>
  );
}

function ContentSection() {
  const formats = [
    ['Social posts', 'Turn a topic or source notes into a LinkedIn draft in your product voice.'],
    [
      'Newsletters',
      'Shape one useful idea into a subject line and a focused issue for your readers.',
    ],
    [
      'Long-form articles',
      'Build a practical article from your notes, with a clear structure and useful takeaways.',
    ],
  ];

  return (
    <Band id="content" className="bg-surface-raised border-border border-t py-16 sm:py-20">
      <h2 className="text-[28px] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[34px]">
        Keep showing up between conversations.
      </h2>
      <p className="text-ink-muted mt-4 max-w-[42em] text-[17px] leading-relaxed">
        Give the Content Studio a topic and your notes. It writes in the voice saved for each
        product, then keeps every post, newsletter, and article editable until you are ready to use
        it.
      </p>

      <ul className="mt-8 grid gap-4 sm:grid-cols-3">
        {formats.map(([title, detail]) => (
          <li key={title} className="border-border bg-surface rounded-2xl border p-5">
            <div className="text-[15px] font-semibold">{title}</div>
            <p className="text-ink-muted mt-1.5 text-[13.5px] leading-relaxed">{detail}</p>
          </li>
        ))}
      </ul>
      <div className="mt-7 flex flex-wrap gap-3">
        <Link
          href="/login"
          className="bg-accent inline-flex items-center justify-center rounded-xl px-5 py-3 text-sm font-medium text-white"
        >
          Open Content Studio
        </Link>
        <Link
          href="/tools/content-checker"
          className="border-border inline-flex items-center justify-center rounded-xl border px-5 py-3 text-sm font-medium"
        >
          Try the free AI-speak checker
        </Link>
      </div>
    </Band>
  );
}

function RefusalSection() {
  return (
    <Band className="border-border border-t py-16 sm:py-20">
      <div className="grid gap-10 lg:grid-cols-2 lg:gap-12">
        <div>
          <h2 className="text-[28px] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[34px]">
            It will tell you no.
          </h2>
          <p className="text-ink-muted mt-4 text-[17px] leading-relaxed">
            The policy engine is arithmetic, not judgement. No model is in the loop, an unknown
            network is a deny, and LinkedIn is never automated by default — only through your own
            session, after you accept the risk, paced and capped. The check runs again when you
            approve, not when the card was made.
          </p>
        </div>

        <div className="border-border bg-surface-raised rounded-2xl border p-5 font-mono text-[12.5px] leading-loose">
          <div className="text-ink-muted">POST /recommendations/rec_8f2/approve</div>
          <div className="text-hot mt-3 font-semibold">409 policy_denied</div>
          <div>gate: suppression</div>
          <div className="text-ink-muted">“this person asked not to be contacted on 4 Aug”</div>
        </div>
      </div>
    </Band>
  );
}

function TerminalSection() {
  return (
    <Band className="border-border border-t py-16 sm:py-20" id="cli">
      <h2 className="text-[28px] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[34px]">
        Or run it from a terminal.
      </h2>
      <p className="text-ink-muted mt-4 max-w-[38em] text-[17px] leading-relaxed">
        <code>og</code> is the same approval queue, prospects and campaigns from the command line,
        through the same policy engine. Install it, then set an API key from Settings.
      </p>
      <pre className="border-border bg-surface-raised mt-6 overflow-x-auto rounded-2xl border p-5 font-mono text-[12.5px] leading-loose">
        <code>{`curl -fsSL https://outreachgraph.com/install.sh | sh

export OUTREACHGRAPH_API_URL=https://outreachgraph.com
export OUTREACHGRAPH_API_TOKEN=og_live_...
og today`}</code>
      </pre>
      <p className="text-ink-muted mt-3 text-[13px]">
        Or <code>npm install -g @profullstack/outreachgraph</code>. Agents can read{' '}
        <a href="/api/v1/public/llms.txt" className="underline">
          llms.txt
        </a>
        .
      </p>
    </Band>
  );
}

function ClosingCta() {
  return (
    <Band className="bg-ink py-16 text-center text-white sm:py-20">
      {/* This band is `bg-ink` in both themes, so the wordmark is safe here. */}
      <BrandWordmark className="mx-auto mb-8 h-16 w-auto sm:h-24" />

      <h2 className="text-[28px] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[34px]">
        Find the people already talking about your problem.
      </h2>
      <p className="mx-auto mt-4 max-w-[34em] text-[17px] leading-relaxed text-[#97a1b0]">
        Start with developer and technical buyers — the richest public signal there is.
      </p>
      <Link
        href="/login"
        className="bg-accent mt-7 inline-flex items-center justify-center rounded-xl px-6 py-3.5 text-sm font-medium text-white"
      >
        Get started free
      </Link>
    </Band>
  );
}

function SiteFooter() {
  return (
    <>
      <Band className="border-border border-t pt-6 pb-2">
        <div className="text-ink-muted flex flex-wrap items-center justify-between gap-4 text-[13px]">
          <BrandLockup size="sm" />
          <span className="flex flex-wrap gap-x-4 gap-y-1">
            <a href="/api/v1/public/llms.txt" className="hover:text-ink">
              API docs
            </a>
            <a href="https://github.com/profullstack/outreachgraph" className="hover:text-ink">
              Code
            </a>
          </span>
        </div>
      </Band>
      <div className="text-ink">
        <Footer site="https://outreachgraph.com/" />
      </div>
    </>
  );
}
