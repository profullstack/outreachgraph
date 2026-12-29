import Link from 'next/link';
import { Footer } from '@profullstack/footer/react';
import { BrandLockup } from './brand';

/**
 * The footer of the public pages: the site's own links, then the Profullstack
 * webring row.
 *
 * Shared by the landing page and the pricing page so the two cannot drift. It
 * paints edge to edge and keeps its content on the landing page's measure.
 */
export function SiteFooter() {
  return (
    <>
      <section className="border-border border-t pt-6 pb-2">
        <div className="mx-auto w-full max-w-5xl px-5 sm:px-8">
          <div className="text-ink-muted flex flex-wrap items-center justify-between gap-4 text-[13px]">
            <BrandLockup size="sm" />
            <span className="flex flex-wrap gap-x-4 gap-y-1">
              <Link href="/pricing" className="hover:text-ink">
                Pricing
              </Link>
              <a href="/api/v1/public/llms.txt" className="hover:text-ink">
                API docs
              </a>
              <a href="https://github.com/profullstack/outreachgraph" className="hover:text-ink">
                Code
              </a>
            </span>
          </div>
        </div>
      </section>
      <div className="text-ink">
        <Footer site="https://outreachgraph.com/" />
      </div>
    </>
  );
}
