import type { BuyerAttributionView } from '../lib/api';

/**
 * Replies to revenue, over the last 30 days: the replies marked sent and what
 * their tagged links brought back. The pixel snippet sits under it, because
 * without it every number after "replies" stays at zero.
 */
export function ReplyAttributionPanel({ view }: { view: BuyerAttributionView }) {
  const { summary, pixel } = view;
  const stats: [string, string][] = [
    ['Replies', String(summary.replies)],
    ['Visits', String(summary.visits)],
    ['Signups', String(summary.signups)],
    ['Purchases', String(summary.purchases)],
    ['Revenue', `$${(summary.revenueCents / 100).toFixed(2)}`],
  ];
  const installed = summary.visits + summary.signups + summary.purchases > 0;
  return (
    <section className="border-border bg-surface-raised mb-4 rounded-2xl border p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-ink-muted text-[11px] font-semibold tracking-wide uppercase">
          Replies to revenue · last 30 days
        </h2>
        <p className="text-ink-muted text-xs">
          Every product link in a draft carries its own <code>og_ref=og.…</code> tag.
        </p>
      </div>
      <dl className="mt-2 grid grid-cols-5 gap-2 text-center">
        {stats.map(([label, value]) => (
          <div key={label} className="border-border bg-surface rounded-xl border px-2 py-2">
            <dt className="text-ink-muted text-[11px]">{label}</dt>
            <dd className="text-lg font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <details className="mt-3" open={!installed}>
        <summary className="cursor-pointer text-sm font-medium">
          {installed ? 'Pixel snippet' : 'Install the pixel to see visits, signups and sales'}
        </summary>
        <p className="text-ink-muted mt-2 text-[13px]">
          Put this on every page of your site. It reads the tag a reply&apos;s link carries, keeps
          it in the visitor&apos;s browser (no cookies) and reports the visit.
        </p>
        <pre className="border-border bg-surface mt-2 overflow-x-auto rounded-lg border p-2 text-xs">
          {pixel.script}
        </pre>
        <p className="text-ink-muted mt-2 text-[13px]">
          Then call <code>{pixel.signup}</code> after a signup and <code>{pixel.purchase}</code>{' '}
          after a purchase, with its value. Your own analytics see the UTM tags on each visit too.
        </p>
      </details>
    </section>
  );
}
