import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Avatar } from '../../../components/avatar';
import { CampaignPicker } from '../../../components/campaign-picker';
import { PageGuide } from '../../../components/page-guide';
import { ReplyLabelChip } from '../../../components/reply-label-chip';
import {
  ApiUnavailableError,
  NotAuthenticatedError,
  fetchInbox,
  fetchProducts,
  relativeTime,
  type InboxFilter,
  type InboxQueue,
} from '../../../lib/api';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Inbox · OutreachGraph' };

const FILTERS: readonly { value: InboxFilter; label: string }[] = [
  { value: 'need_reply', label: 'Needs reply' },
  { value: 'replied', label: 'Replied' },
  { value: 'all', label: 'All' },
];

function isFilter(value: string | undefined): value is InboxFilter {
  return value === 'need_reply' || value === 'replied' || value === 'sent' || value === 'all';
}

/**
 * Every conversation in the workspace, newest first.
 *
 * Opens on "Needs reply" because that is the question someone opens an inbox
 * to answer. An out-of-office never lands there: it is a machine talking, and
 * the thread shows it without pretending anyone is waiting on us.
 */
export default async function InboxPage({
  searchParams,
}: {
  searchParams: Promise<{
    filter?: string;
    label?: string;
    product?: string;
    queue?: string;
    before?: string;
    before_person?: string;
  }>;
}) {
  const {
    filter: requested,
    label,
    product,
    queue: queueParam,
    before,
    before_person,
  } = await searchParams;
  const queue = queueParam === 'mine' || queueParam === 'overdue' ? queueParam : undefined;
  const filter: InboxFilter = isFilter(requested) ? requested : queue ? 'all' : 'need_reply';

  let inbox: Awaited<ReturnType<typeof fetchInbox>>;
  let products: Awaited<ReturnType<typeof fetchProducts>> = [];

  try {
    [inbox, products] = await Promise.all([
      fetchInbox(filter, label, product, {
        ...(queue ? { queue } : {}),
        ...(before ? { before } : {}),
        ...(before_person ? { beforePerson: before_person } : {}),
      }),
      // The picker is a convenience; the inbox must render without it.
      fetchProducts().catch((error: unknown) => {
        if (error instanceof NotAuthenticatedError) throw error;
        return [];
      }),
    ]);
  } catch (error) {
    if (error instanceof NotAuthenticatedError) redirect('/login');
    if (error instanceof ApiUnavailableError) {
      return (
        <p className="text-ink-muted pt-8 text-center text-sm">
          The API is not reachable right now.
        </p>
      );
    }
    throw error;
  }

  const { conversations, team_inbox: teamInbox } = inbox;
  function inboxUrl(selected: InboxFilter, selectedQueue?: InboxQueue, selectedLabel = label) {
    const query = new URLSearchParams({ filter: selected });
    if (selectedQueue) query.set('queue', selectedQueue);
    if (selectedLabel) query.set('label', selectedLabel);
    if (product) query.set('product', product);
    return `/inbox?${query}`;
  }

  const productPickerUrl = `/inbox?${new URLSearchParams({
    filter,
    ...(queue ? { queue } : {}),
    ...(label ? { label } : {}),
  })}`;
  const nextPage = inbox.next_before
    ? `${inboxUrl(filter, queue)}&${new URLSearchParams({
        before: inbox.next_before,
        ...(inbox.next_before_person ? { before_person: inbox.next_before_person } : {}),
      })}`
    : null;
  const back = `${inboxUrl(filter, queue)}${before ? `&before=${encodeURIComponent(before)}` : ''}${before_person ? `&before_person=${encodeURIComponent(before_person)}` : ''}`;

  return (
    <div className="pt-4">
      <header className="mb-3">
        <h1 className="text-xl font-semibold">Inbox</h1>
        <p className="text-ink-muted text-sm">
          Replies are labelled as they arrive, and the ones worth answering come with a drafted
          reply.
        </p>
      </header>

      <PageGuide page="inbox" />

      {products.length > 1 ? (
        <CampaignPicker
          basePath={productPickerUrl}
          param="product"
          selected={product}
          allLabel="All products"
          campaigns={products
            .filter((p) => p.configured)
            .map((p) => ({ id: p.offeringId, name: p.name, autopilot: p.autopilot }))}
        />
      ) : null}

      <nav aria-label="Filter" className="mb-4 flex flex-wrap gap-2">
        {[
          ...FILTERS.map((option) => ({ ...option, queue: undefined })),
          ...(teamInbox
            ? ([
                { value: 'all', label: 'Assigned to me', queue: 'mine' },
                { value: 'all', label: 'Overdue', queue: 'overdue' },
              ] as const)
            : []),
        ].map((option) => (
          <Link
            key={option.queue ?? option.value}
            href={inboxUrl(option.value, option.queue)}
            aria-current={option.value === filter && option.queue === queue ? 'page' : undefined}
            className={`rounded-full border px-3 py-1 text-sm ${
              option.value === filter && option.queue === queue
                ? 'border-accent text-accent font-medium'
                : 'border-border text-ink-muted'
            }`}
          >
            {option.label}
          </Link>
        ))}
      </nav>

      {!teamInbox ? (
        <p className="text-ink-muted mb-4 text-sm">
          Assign conversations and track follow-up deadlines with{' '}
          <Link href="/billing#team-inbox" className="text-accent underline">
            Team Inbox
          </Link>
          .
        </p>
      ) : null}

      {label ? (
        <p className="text-ink-muted mb-3 text-xs">
          Showing replies labelled <span className="text-ink font-medium">{label}</span>.{' '}
          <Link href={inboxUrl(filter, queue, '')} className="underline">
            Clear
          </Link>
        </p>
      ) : null}

      {queue && !teamInbox ? null : conversations.length === 0 ? (
        <div className="border-border text-ink-muted rounded-2xl border border-dashed p-8 text-center text-sm">
          {queue === 'overdue'
            ? 'No overdue follow-ups.'
            : queue === 'mine'
              ? 'No conversations assigned to you.'
              : filter === 'need_reply'
                ? 'Nobody is waiting on you. Replies land here as the mailbox is read.'
                : 'No conversations yet.'}
        </div>
      ) : (
        <ul className="border-border divide-border divide-y overflow-hidden rounded-2xl border">
          {conversations.map((conv) => (
            <li key={conv.person_id}>
              <Link
                href={`/inbox/${encodeURIComponent(conv.person_id)}?${new URLSearchParams({ back })}`}
                className="bg-surface-raised flex gap-3 p-4"
              >
                <Avatar name={conv.name} src={conv.avatar_url} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{conv.name}</span>
                    <span className="text-ink-muted shrink-0 text-xs">
                      {relativeTime(conv.last_message_at)}
                    </span>
                  </div>
                  <p className="text-ink-muted truncate text-xs">
                    {[conv.title, conv.company].filter(Boolean).join(' · ') ||
                      conv.networks.join(', ')}
                  </p>
                  <p className="mt-1 line-clamp-2 text-sm">
                    <span className="text-ink-muted">
                      {conv.last_message_from === 'us'
                        ? 'You: '
                        : conv.last_message_from === 'automated'
                          ? 'Auto: '
                          : ''}
                    </span>
                    {conv.last_message_preview ?? ''}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {conv.product_name ? (
                      <span className="border-border text-ink-muted rounded-full border px-2 py-0.5 text-[11px]">
                        {conv.product_name}
                      </span>
                    ) : null}
                    {conv.label ? (
                      <ReplyLabelChip label={conv.label.label} confidence={conv.label.confidence} />
                    ) : null}
                    {conv.pending_reply_id ? (
                      <span className="text-accent text-[11px] font-medium">Draft ready</span>
                    ) : null}
                    {conv.follow_up && !conv.suppressed ? (
                      <>
                        <span className="text-ink-muted text-xs">
                          {conv.follow_up.ownerName ?? 'Unassigned'}
                        </span>
                        {conv.follow_up.dueDate ? (
                          <span
                            className={`text-xs ${conv.follow_up.overdue ? 'text-hot font-medium' : 'text-ink-muted'}`}
                          >
                            {conv.follow_up.overdue ? 'Overdue' : 'Due'}{' '}
                            <time dateTime={conv.follow_up.dueDate}>{conv.follow_up.dueDate}</time>
                          </span>
                        ) : null}
                      </>
                    ) : null}
                    {conv.suppressed ? (
                      <span className="text-hot text-[11px] font-medium">Do not contact</span>
                    ) : null}
                  </div>
                  {conv.follow_up?.nextAction && !conv.suppressed ? (
                    <p className="text-ink-muted mt-1 line-clamp-1 text-xs">
                      {conv.follow_up.nextAction}
                    </p>
                  ) : null}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}

      {nextPage ? (
        <Link href={nextPage} className="text-accent mt-4 inline-block text-sm underline">
          Older conversations
        </Link>
      ) : null}
    </div>
  );
}
