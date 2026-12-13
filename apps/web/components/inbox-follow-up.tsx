'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import type { InboxFollowUpView, InboxOwnerView } from '../lib/api';

export function InboxFollowUp({
  personId,
  initial,
  owners,
}: {
  personId: string;
  initial: InboxFollowUpView;
  owners: readonly InboxOwnerView[];
}) {
  const router = useRouter();
  const [saved, setSaved] = useState(initial);
  const [owner, setOwner] = useState(initial.ownerUserId ?? '');
  const [dueDate, setDueDate] = useState(initial.dueDate ?? '');
  const [nextAction, setNextAction] = useState(initial.nextAction ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const dirty =
    (owner || null) !== saved.ownerUserId ||
    (dueDate || null) !== saved.dueDate ||
    (nextAction.trim() || null) !== saved.nextAction;

  async function save(done: boolean) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch(`/api/v1/inbox/${encodeURIComponent(personId)}/follow-up`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          ownerUserId: done ? saved.ownerUserId : owner || null,
          dueDate: done ? null : dueDate || null,
          nextAction: done ? null : nextAction.trim() || null,
          revision: saved.revision,
        }),
      });
      const result = (await response.json()) as {
        follow_up?: InboxFollowUpView;
        error?: { message?: string };
      };
      if (!response.ok || !result.follow_up) {
        setError(result.error?.message ?? 'Could not save the follow-up.');
        return;
      }
      setSaved(result.follow_up);
      setOwner(result.follow_up.ownerUserId ?? '');
      setDueDate(result.follow_up.dueDate ?? '');
      setNextAction(result.follow_up.nextAction ?? '');
      setNotice(done ? 'Follow-up completed.' : 'Follow-up saved.');
      router.refresh();
    } catch {
      setError('Could not reach the server. Try again.');
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy && dirty) void save(false);
  }

  return (
    <section className="border-border bg-surface-raised mb-4 rounded-xl border p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">Follow-up</h2>
        {saved.overdue ? <span className="text-hot text-xs font-medium">Overdue</span> : null}
      </div>
      <form onSubmit={submit}>
        <fieldset disabled={busy} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="grid min-w-0 gap-1 text-sm">
            Owner
            <select
              value={owner}
              onChange={(event) => setOwner(event.target.value)}
              className="border-border bg-surface min-w-0 rounded-lg border px-2 py-2"
            >
              <option value="">Unassigned</option>
              {owners.map((teammate) => (
                <option key={teammate.userId} value={teammate.userId}>
                  {teammate.name}
                </option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 gap-1 text-sm">
            Due date (UTC)
            <input
              type="date"
              value={dueDate}
              onChange={(event) => setDueDate(event.target.value)}
              className="border-border bg-surface min-w-0 rounded-lg border px-2 py-2"
            />
          </label>
          <label className="grid gap-1 text-sm sm:col-span-2">
            Next action
            <input
              value={nextAction}
              maxLength={300}
              onChange={(event) => setNextAction(event.target.value)}
              className="border-border bg-surface min-w-0 rounded-lg border px-2 py-2"
            />
          </label>
        </fieldset>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="submit"
            disabled={busy || !dirty}
            className="bg-accent rounded-lg px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
          >
            {busy ? 'Saving…' : 'Save follow-up'}
          </button>
          {saved.dueDate || saved.nextAction ? (
            <button
              type="button"
              disabled={busy || dirty}
              onClick={() => void save(true)}
              className="border-border rounded-lg border px-3 py-2 text-sm disabled:opacity-60"
            >
              Mark complete
            </button>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="text-hot mt-2 text-sm">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="text-good mt-2 text-sm">
            {notice}
          </p>
        ) : null}
      </form>
    </section>
  );
}
