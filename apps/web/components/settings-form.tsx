'use client';

import { useState, type FormEvent } from 'react';
import type { SettingsView } from '../lib/api';

/**
 * Notification and autopilot settings.
 *
 * These are the controls that matter once the product runs unattended: where
 * the mail goes, how loud it is, and how much it is allowed to send in a day.
 * The daily cap in particular is the thing standing between a misconfigured
 * campaign and a burnt sending domain, so it is on this page rather than
 * buried in an environment variable.
 */
export function SettingsForm({ initial }: { initial: SettingsView }) {
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    setSaved(false);

    try {
      const response = await fetch('/api/v1/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          notifyEmail: form.notifyEmail || null,
          replyToEmail: form.replyToEmail || null,
          bookingUrl: form.bookingUrl || null,
          instantAlerts: form.instantAlerts,
          dailyDigest: form.dailyDigest,
          digestHourUtc: form.digestHourUtc,
          alertMinOpportunity: form.alertMinOpportunity,
          autopilotDailyCap: form.autopilotDailyCap,
          // PUT replaces the whole document, so every field this form owns has
          // to be sent every time. Omitting `trackLinks` would silently turn
          // tracking off whenever anybody saved an unrelated preference.
          trackLinks: form.trackLinks,
          trackOpens: form.trackOpens,
          blueskyAutopilot: form.blueskyAutopilot,
          trackingOrigin: form.trackingOrigin || null,
        }),
      });

      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        setError(payload?.error?.message ?? `that failed (${response.status})`);
        return;
      }

      setSaved(true);
    } catch {
      setError('could not reach the server');
    } finally {
      setBusy(false);
    }
  }

  const update = <K extends keyof SettingsView>(key: K, value: SettingsView[K]): void => {
    setForm((current) => ({ ...current, [key]: value }));
    setSaved(false);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <section className="border-border bg-surface-raised rounded-2xl border p-4">
        <h2 className="text-sm font-semibold">Where mail goes</h2>

        <label htmlFor="notify" className="text-ink-muted mt-3 block text-xs">
          Notifications
        </label>
        <input
          id="notify"
          type="email"
          value={form.notifyEmail ?? ''}
          onChange={(e) => update('notifyEmail', e.target.value)}
          placeholder={form.effectiveNotifyEmail ?? 'your address'}
          className="border-border bg-surface mt-1 w-full rounded-xl border px-3 py-2.5"
        />
        <p className="text-ink-muted mt-1 text-xs">
          {form.notifyEmail
            ? 'Alerts and the digest go here.'
            : `Leave blank to use ${form.effectiveNotifyEmail ?? 'the account owner’s address'}.`}
        </p>

        <label htmlFor="replyto" className="text-ink-muted mt-4 block text-xs">
          Replies from prospects
        </label>
        <input
          id="replyto"
          type="email"
          value={form.replyToEmail ?? ''}
          onChange={(e) => update('replyToEmail', e.target.value)}
          placeholder={form.effectiveNotifyEmail ?? 'your address'}
          className="border-border bg-surface mt-1 w-full rounded-xl border px-3 py-2.5"
        />
        <p className="text-ink-muted mt-1 text-xs">
          Where a prospect&rsquo;s reply lands — the one part you handle. Connecting your own mail
          server above overrides this with its own reply address.
        </p>

        <label htmlFor="booking" className="text-ink-muted mt-4 block text-xs">
          Booking link
        </label>
        <input
          id="booking"
          type="url"
          value={form.bookingUrl ?? ''}
          onChange={(e) => update('bookingUrl', e.target.value)}
          placeholder="https://calendly.com/you/intro"
          className="border-border bg-surface mt-1 w-full rounded-xl border px-3 py-2.5"
        />
        <p className="text-ink-muted mt-1 text-xs">
          Sent in every answer to someone who says they are interested, so they can book a call
          straight away.
        </p>
      </section>

      <section className="border-border bg-surface-raised rounded-2xl border p-4">
        <h2 className="text-sm font-semibold">When to interrupt you</h2>

        <label className="mt-3 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.instantAlerts}
            onChange={(e) => update('instantAlerts', e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-medium">Email me the moment a lead is found</span>
            <span className="text-ink-muted block text-[13px] leading-relaxed">
              One message per person, never twice for the same one.
            </span>
          </span>
        </label>

        <label htmlFor="floor" className="text-ink-muted mt-4 block text-xs">
          Only for leads scoring at least {form.alertMinOpportunity}
        </label>
        <input
          id="floor"
          type="range"
          min={0}
          max={100}
          step={5}
          value={form.alertMinOpportunity}
          onChange={(e) => update('alertMinOpportunity', Number(e.target.value))}
          className="mt-2 w-full"
        />

        <label className="mt-5 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.dailyDigest}
            onChange={(e) => update('dailyDigest', e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-medium">Send a daily summary</span>
            <span className="text-ink-muted block text-[13px] leading-relaxed">
              New replies, sends, discoveries, approvals and next steps by campaign. Sent even on a
              quiet day.
            </span>
          </span>
        </label>

        <div className="mt-2 text-xs text-ink-muted" role="status">
          {form.notificationMailerConfigured === false
            ? 'Notification mail is not configured on the server.'
            : !form.notifyEmail && !form.effectiveNotifyEmail
              ? 'No verified notification recipient. Verify your account email or set a notification address.'
              : form.lastDigestSentOn
                ? `Last daily summary sent: ${form.lastDigestSentOn} (UTC).`
                : 'No daily summary has been sent yet.'}
        </div>

        <label htmlFor="hour" className="text-ink-muted mt-4 block text-xs">
          Digest hour (UTC)
        </label>
        <input
          id="hour"
          type="number"
          min={0}
          max={23}
          value={form.digestHourUtc}
          onChange={(e) => update('digestHourUtc', Number(e.target.value))}
          className="border-border bg-surface mt-1 w-24 rounded-xl border px-3 py-2.5 tabular-nums"
        />
      </section>

      <section className="border-border bg-surface-raised rounded-2xl border p-4">
        <h2 className="text-sm font-semibold">Autopilot limits</h2>

        <label htmlFor="cap" className="text-ink-muted mt-3 block text-xs">
          Most messages to send per day
        </label>
        <input
          id="cap"
          type="number"
          min={0}
          max={500}
          value={form.autopilotDailyCap}
          onChange={(e) => update('autopilotDailyCap', Number(e.target.value))}
          className="border-border bg-surface mt-1 w-28 rounded-xl border px-3 py-2.5 tabular-nums"
        />
        <p className="text-ink-muted mt-1 text-xs">
          Across every campaign. Set to 0 to stop all unattended sending without switching campaigns
          off one at a time.
        </p>
      </section>

      <section className="border-border bg-surface-raised rounded-2xl border p-4">
        <h2 className="text-sm font-semibold">Link tracking</h2>

        <label className="mt-3 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.trackLinks}
            onChange={(e) => update('trackLinks', e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-medium">Rewrite links so clicks are counted</span>
            <span className="text-ink-muted block text-[13px] leading-relaxed">
              Off by default, and worth thinking about: outreach here is plain text meant to read as
              though a person typed it, and a rewritten link is visible in plain text — the
              recipient sees our address rather than the destination.
            </span>
          </span>
        </label>

        {form.trackLinks ? (
          <>
            <label htmlFor="tracking-origin" className="text-ink-muted mt-4 block text-xs">
              Tracking domain
            </label>
            <input
              id="tracking-origin"
              value={form.trackingOrigin ?? ''}
              onChange={(e) => update('trackingOrigin', e.target.value)}
              placeholder={form.effectiveTrackingOrigin ?? 'https://app.outreachgraph.com'}
              className="border-border bg-surface mt-1 w-full rounded-xl border px-3 py-2.5"
            />
            <p className="text-ink-muted mt-1 text-xs">
              {form.trackingOrigin
                ? 'Links will point here.'
                : `Leave blank to use ${form.effectiveTrackingOrigin ?? 'this deployment’s own address'}.`}
            </p>
          </>
        ) : null}

        <label className="mt-4 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.trackOpens}
            onChange={(e) => update('trackOpens', e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-medium">Count opens with a tracking pixel</span>
            <span className="text-ink-muted block text-[13px] leading-relaxed">
              Off by default. Turning it on sends an HTML copy of each message carrying one
              invisible image. Treat the number as an upper bound: Apple Mail Privacy Protection
              fetches every image on delivery, so an “open” is often a mail server rather than a
              person. Opens are reported next to each A/B variant and never raise a prospect’s
              score.
            </span>
          </span>
        </label>

        <label className="mt-4 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.blueskyAutopilot}
            onChange={(e) => update('blueskyAutopilot', e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-medium">Autopilot follows and replies on Bluesky</span>
            <span className="text-ink-muted block text-[13px] leading-relaxed">
              Off by default. On autopilot campaigns, Bluesky follows and drafted replies go out
              from your connected account instead of waiting in Needs you: one at a time, at least
              six minutes apart, at most 40 follows and 10 replies a day. Direct messages are never
              sent automatically.
            </span>
          </span>
        </label>
      </section>

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={busy}
          className="bg-accent rounded-xl px-5 py-3 text-sm font-medium text-white disabled:opacity-40"
        >
          {busy ? 'Saving…' : 'Save'}
        </button>
        {saved ? <span className="text-ink-muted text-sm">Saved.</span> : null}
      </div>

      {error ? (
        <p role="alert" className="text-hot text-sm">
          {error}
        </p>
      ) : null}
    </form>
  );
}
