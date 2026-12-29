import Link from 'next/link';
import { BuyerPreviewTool } from '../../../components/buyer-preview-tool';

export const metadata = {
  title: 'Find people asking for what you sell · OutreachGraph',
  description:
    'Paste your website and see real Reddit, Hacker News and Bluesky posts from people looking for a product like yours, each scored for fit. Free, no sign-up.',
};

/**
 * The buyer preview, public: the product's output before the signup, which is
 * the most convincing thing the landing page can show.
 */
export default async function FindBuyersPage({
  searchParams,
}: {
  searchParams: Promise<{ url?: string }>;
}) {
  const { url } = await searchParams;
  return (
    <div className="mx-auto min-h-screen w-full max-w-3xl px-5 py-8 sm:px-8 sm:py-12">
      <nav className="mb-10 flex items-center justify-between">
        <Link href="/" className="text-sm font-semibold">
          OutreachGraph
        </Link>
        <div className="flex items-center gap-5">
          <Link href="/pricing" className="text-sm font-medium">
            Pricing
          </Link>
          <Link href="/login" className="border-border rounded-xl border px-4 py-2 text-sm">
            Sign in
          </Link>
        </div>
      </nav>
      <header className="mb-6">
        <p className="text-ink-muted font-mono text-[11px] tracking-[0.14em] uppercase">
          Free · no sign-up
        </p>
        <h1 className="mt-2 text-3xl leading-tight font-semibold tracking-[-0.03em]">
          Who is asking for what you sell, right now?
        </h1>
        <p className="text-ink-muted mt-3 max-w-xl text-base leading-relaxed">
          Paste your website. We read it, search the last two weeks of Reddit, Hacker News and
          Bluesky, and score every match for buying intent against your product. Job posts, vendors
          and self-promotion are filtered out.
        </p>
      </header>
      <BuyerPreviewTool initialUrl={typeof url === 'string' ? url.slice(0, 200) : ''} />
    </div>
  );
}
