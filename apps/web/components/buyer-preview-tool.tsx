'use client';

import Link from 'next/link';
import { useState } from 'react';

interface Conversation {
  readonly source: string;
  readonly where: string;
  readonly title: string;
  readonly excerpt: string;
  readonly url: string;
  readonly postedAt: string;
  readonly fit: number;
  readonly reason?: string;
}

interface Preview {
  readonly site: { readonly url: string; readonly name: string; readonly description?: string };
  readonly keywords: readonly string[];
  readonly subreddits: readonly string[];
  readonly read: number;
  readonly conversations: readonly Conversation[];
  readonly judged: boolean;
}

function ago(iso: string): string {
  const hours = Math.max(1, Math.round((Date.now() - Date.parse(iso)) / 3_600_000));
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * Paste a website, see the people asking for what it sells. The API reads the
 * site, the Reddit archive, Hacker News and Bluesky; it takes up to a minute
 * the first time and is instant for a day after.
 */
export function BuyerPreviewTool({ initialUrl = '' }: { initialUrl?: string }) {
  const [url, setUrl] = useState(initialUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [preview, setPreview] = useState<Preview | undefined>();

  async function run(event: React.FormEvent) {
    event.preventDefault();
    if (!url.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    setPreview(undefined);
    type Body = { preview?: Preview; id?: string; error?: { message?: string } };
    try {
      let response = await fetch('/api/v1/public/buyers/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      let body = (await response.json().catch(() => ({}))) as Body;
      // A slow answer is a job: poll it for up to five minutes.
      const deadline = Date.now() + 5 * 60_000;
      while (response.status === 202 && body.id && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        response = await fetch(`/api/v1/public/buyers/preview/${encodeURIComponent(body.id)}`);
        body = { id: body.id, ...((await response.json().catch(() => ({}))) as Body) };
      }
      if (!response.ok || !body.preview) {
        setError(body.error?.message ?? 'Something went wrong. Try again in a minute.');
      } else {
        setPreview(body.preview);
      }
    } catch {
      setError('Could not reach the server. Try again in a minute.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <form onSubmit={run} className="flex flex-col gap-2 sm:flex-row">
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="yourproduct.com"
          aria-label="Your website"
          inputMode="url"
          className="border-border bg-surface flex-1 rounded-xl border px-4 py-3 text-sm"
        />
        <button
          type="submit"
          disabled={busy || !url.trim()}
          className="bg-accent rounded-xl px-6 py-3 text-sm font-medium text-white disabled:opacity-60"
        >
          {busy ? 'Reading Reddit, HN and Bluesky…' : 'Find my buyers'}
        </button>
      </form>
      {busy ? (
        <p className="text-ink-muted mt-3 text-[13px]">
          This reads your site, then two weeks of posts, and scores them on the c0mpute network. It
          can take a few minutes the first time; keep this tab open.
        </p>
      ) : null}
      {error ? <p className="mt-3 text-sm text-red-700">{error}</p> : null}

      {preview ? (
        <div className="mt-6">
          <p className="text-ink-muted text-[13px]">
            Read {preview.read.toLocaleString()} posts for <strong>{preview.site.name}</strong>,
            searching {preview.keywords.map((k) => `“${k}”`).join(', ')}
            {preview.subreddits.length
              ? ` in ${preview.subreddits.map((s) => `r/${s}`).join(', ')}, Hacker News and Bluesky`
              : ' on Hacker News and Bluesky'}
            .
          </p>
          {preview.conversations.length === 0 ? (
            <p className="border-border text-ink-muted mt-4 rounded-2xl border border-dashed p-6 text-center text-sm">
              Nobody asked in the last two weeks under these words. A monitor keeps looking every
              few hours and learns better words from your product.
            </p>
          ) : (
            <ul className="mt-4 space-y-3">
              {preview.conversations.map((c) => (
                <li key={c.url} className="border-border bg-surface rounded-2xl border p-4">
                  <div className="text-ink-muted mb-1 flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-medium">{c.where}</span>
                    <span className="bg-accent/10 text-accent rounded-full px-2 py-0.5 font-semibold">
                      Fit {c.fit}
                    </span>
                    <span>{ago(c.postedAt)}</span>
                  </div>
                  <a
                    href={c.url}
                    target="_blank"
                    rel="noopener nofollow"
                    className="block font-medium hover:underline"
                  >
                    {c.title}
                  </a>
                  {c.reason ? <p className="text-ink-muted mt-1 text-sm">{c.reason}</p> : null}
                </li>
              ))}
            </ul>
          )}
          <div className="border-border bg-surface-raised mt-6 rounded-2xl border p-5">
            <p className="font-medium">Want these every few hours, with replies drafted?</p>
            <p className="text-ink-muted mt-1 text-sm">
              A monitor scores every new post, drafts a reply that answers first and follows each
              community&apos;s link rules, and traces the reply to the visit, signup and sale.
            </p>
            <Link
              href="/login"
              className="bg-accent mt-3 inline-block rounded-xl px-5 py-2.5 text-sm font-medium text-white"
            >
              Start free
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}
