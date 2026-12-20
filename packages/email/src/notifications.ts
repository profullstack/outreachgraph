/**
 * What the product tells you while it runs unattended.
 *
 * Autopilot means nobody is watching the screen, so the mail *is* the
 * interface. Two kinds, and the split matters:
 *
 *   - A **lead alert** is an interruption. It fires the moment someone worth
 *     talking to is found, and it has to be worth the interruption — one
 *     person, why they surfaced, and what was sent to them.
 *   - The **daily digest** is a summary. It is the thing you read instead of
 *     opening the app, so it has to be complete enough that not opening the
 *     app is a reasonable choice.
 *
 * Both are written to be readable with images off and links unclicked, because
 * that is how most people will see them.
 */

import type { Message } from './mailer';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Absolute, on the origin the links point at. Same derivation as the verify mail. */
function markUrl(link: string): string | undefined {
  try {
    return new URL('/favicon.png', link).toString();
  } catch {
    return undefined;
  }
}

export function markHtml(appUrl: string): string {
  const mark = markUrl(appUrl);
  return mark
    ? `<p><img src="${escapeHtml(mark)}" alt="OutreachGraph" width="48" height="48" ` +
        'style="width:48px;height:48px;border:0" /></p>'
    : '';
}

/** The one-line "why you got this and how to stop" footer both mails carry. */
export function footer(appUrl: string): { text: string; html: string } {
  const settings = `${appUrl.replace(/\/$/, '')}/settings`;
  return {
    text: `\n\n—\nYou are getting this because notifications are on for your workspace.\nChange or switch them off: ${settings}`,
    html:
      '<hr style="border:0;border-top:1px solid #e5e5e5;margin:24px 0" />' +
      '<p style="color:#666;font-size:13px">You are getting this because notifications are on ' +
      `for your workspace. <a href="${escapeHtml(settings)}">Change or switch them off</a>.</p>`,
  };
}

export interface LeadAlert {
  readonly personName: string;
  readonly personId: string;
  readonly title?: string;
  readonly companyName?: string;
  readonly companyDomain?: string;
  readonly opportunity?: number;
  /** Why this person surfaced — the recommendation's reason, in its own words. */
  readonly reason?: string;
  /** The signals the draft was grounded in, one line each. */
  readonly evidence?: readonly string[];
  /** Set when autopilot already sent to them; absent when it is waiting on you. */
  readonly sentTo?: string;
  readonly draftSubject?: string;
  readonly draftBody?: string;
}

/**
 * The instant "we found someone" mail.
 *
 * The subject line carries the name and company because that is all most
 * people will read on a phone, and a subject of "New lead" tells them nothing
 * they can act on.
 */
export function leadAlertEmail(to: string, alert: LeadAlert, appUrl: string): Message {
  const base = appUrl.replace(/\/$/, '');
  const link = `${base}/prospects/${alert.personId}`;
  const where = [alert.title, alert.companyName].filter(Boolean).join(' at ');

  const subject = alert.companyName
    ? `New lead: ${alert.personName} at ${alert.companyName}`
    : `New lead: ${alert.personName}`;

  const status = alert.sentTo
    ? `Autopilot has already written to them at ${alert.sentTo}. Replies come straight to you.`
    : 'This one is waiting for your approval before anything is sent.';

  const text = [
    `${alert.personName}${where ? ` — ${where}` : ''}`,
    alert.companyDomain ? alert.companyDomain : '',
    alert.opportunity !== undefined ? `Opportunity score: ${alert.opportunity}` : '',
    '',
    alert.reason ? `Why: ${alert.reason}` : '',
    alert.evidence?.length
      ? `\nBased on:\n${alert.evidence.map((e) => `  · ${e}`).join('\n')}`
      : '',
    '',
    status,
    '',
    alert.draftSubject ? `Subject: ${alert.draftSubject}` : '',
    alert.draftBody ? `\n${alert.draftBody}` : '',
    '',
    link,
  ]
    .filter((line) => line !== '')
    .join('\n');

  const foot = footer(base);

  const html = [
    markHtml(base),
    `<p style="font-size:18px;margin:0 0 4px"><strong>${escapeHtml(alert.personName)}</strong></p>`,
    where ? `<p style="margin:0 0 12px;color:#444">${escapeHtml(where)}</p>` : '',
    alert.opportunity !== undefined
      ? `<p style="margin:0 0 12px">Opportunity score <strong>${alert.opportunity}</strong></p>`
      : '',
    alert.reason ? `<p>${escapeHtml(alert.reason)}</p>` : '',
    alert.evidence?.length
      ? `<ul>${alert.evidence.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul>`
      : '',
    `<p>${escapeHtml(status)}</p>`,
    alert.draftBody
      ? '<blockquote style="border-left:3px solid #e5e5e5;margin:16px 0;padding:4px 0 4px 12px;color:#333">' +
        (alert.draftSubject
          ? `<p style="margin:0 0 8px"><strong>${escapeHtml(alert.draftSubject)}</strong></p>`
          : '') +
        `<p style="margin:0;white-space:pre-wrap">${escapeHtml(alert.draftBody)}</p>` +
        '</blockquote>'
      : '',
    `<p><a href="${escapeHtml(link)}">Open this prospect</a></p>`,
    foot.html,
  ].join('');

  return { to, subject: `${subject} · OutreachGraph`, text: text + foot.text, html };
}

export interface DigestLead {
  readonly personName: string;
  readonly personId: string;
  readonly title?: string;
  readonly companyName?: string;
  readonly opportunity?: number;
  readonly sentTo?: string;
  /** A picture they published, when one is known. HTML only; text reads fine without. */
  readonly avatarUrl?: string;
}

export interface DigestCampaign {
  readonly name: string;
  readonly status: string;
  readonly peopleFound: number;
  readonly messagesSent: number;
  readonly repliesReceived: number;
  readonly awaitingApproval: number;
}

/** The latest human reply by a contact in a campaign; never the message body. */
export interface DigestReply {
  readonly personId: string;
  readonly personName: string;
  readonly companyName?: string;
  readonly campaignName: string;
  readonly label?: string;
  readonly count: number;
}

export interface DailyDigest {
  /** The UTC date this digest covers, `YYYY-MM-DD`. */
  readonly date: string;
  /**
   * Whose digest this is. One person can own several workspaces (a test one
   * among them), and two digests that differ only in their numbers read as
   * one product contradicting itself.
   */
  readonly workspaceName?: string;
  /** The counts below cover the 24 hours before the digest was sent. */
  readonly sitesCrawled: number;
  readonly peopleFound: number;
  readonly messagesSent: number;
  /** Every pending card, whoever will act on it. */
  readonly awaitingApproval: number;
  /**
   * The pending cards autopilot will send itself, and how many of those are
   * currently held by a limit. Absent when the workspace has no campaign on
   * autopilot, in which case "awaiting approval" says everything.
   */
  readonly autopilotQueue?: { readonly total: number; readonly held: number };
  /**
   * Pending cards only a human can act on — LinkedIn, X, GitHub — where the
   * product drafts and the person acts in the network's own interface.
   */
  readonly needsYou?: {
    readonly total: number;
    readonly byNetwork: Readonly<Record<string, number>>;
  };
  readonly repliesReceived?: number;
  readonly campaigns?: readonly DigestCampaign[];
  readonly replies?: readonly DigestReply[];
  readonly summary?: readonly string[];
  readonly leads: readonly DigestLead[];
  /** Campaigns that produced nothing, and why, when the reason is knowable. */
  readonly notes?: readonly string[];
}

/**
 * The once-a-day summary.
 *
 * A digest for a day where nothing happened is still sent, and says so. The
 * alternative — silence — is indistinguishable from the product being broken,
 * which is the exact failure this whole change exists to fix.
 */
export function dailyDigestEmail(to: string, digest: DailyDigest, appUrl: string): Message {
  const base = appUrl.replace(/\/$/, '');
  const quiet = digest.peopleFound === 0 && digest.messagesSent === 0 && !digest.repliesReceived;

  const whose = digest.workspaceName ? ` · ${digest.workspaceName}` : '';
  const subject = digest.repliesReceived
    ? `${digest.repliesReceived} ${digest.repliesReceived === 1 ? 'reply' : 'replies'}, ${digest.messagesSent} sent${whose} · OutreachGraph`
    : quiet
      ? `Nothing new today${whose} · OutreachGraph`
      : `${digest.peopleFound} new ${digest.peopleFound === 1 ? 'lead' : 'leads'}, ` +
        `${digest.messagesSent} sent${whose} · OutreachGraph`;

  // "Awaiting approval: 1117" was the line that got this digest replied to
  // with "why is it not sending?". Most of those cards were not waiting for
  // anyone: autopilot was going to send them, and was holding them under a
  // limit. The split says which is which, and the notes say what the limit is.
  const queue = digest.autopilotQueue;
  const needsYou = digest.needsYou;
  const networks = needsYou
    ? Object.entries(needsYou.byNetwork)
        .filter(([, n]) => n > 0)
        .map(([network, n]) => `${networkName(network)} ${n}`)
        .join(', ')
    : '';

  const counts = [
    digest.campaigns ? '' : `Sites read:        ${digest.sitesCrawled}`,
    `New people:        ${digest.peopleFound}`,
    `Messages sent:     ${digest.messagesSent}`,
    queue
      ? `Autopilot queue:   ${queue.total}${queue.held > 0 ? ` (${queue.held} held by a limit)` : ''}`
      : '',
    needsYou ? `Needs you:         ${needsYou.total}${networks ? ` (${networks})` : ''}` : '',
    !queue && !needsYou ? `Awaiting approval: ${digest.awaitingApproval}` : '',
    digest.repliesReceived !== undefined ? `Replies:           ${digest.repliesReceived}` : '',
  ].filter(Boolean);

  const leadLines = digest.leads.map((lead) => {
    const where = [lead.title, lead.companyName].filter(Boolean).join(' at ');
    const score = lead.opportunity !== undefined ? ` [${lead.opportunity}]` : '';
    const sent = lead.sentTo ? ' — written to' : '';
    return `  · ${lead.personName}${where ? ` — ${where}` : ''}${score}${sent}`;
  });

  const campaignRows = digest.campaigns?.slice(0, 20) ?? [];
  const moreCampaigns = (digest.campaigns?.length ?? 0) - campaignRows.length;
  const replyRows = digest.replies ?? [];
  const moreReplies = Math.max(
    0,
    (digest.repliesReceived ?? 0) - replyRows.reduce((sum, r) => sum + r.count, 0),
  );
  const campaignLine = (c: DigestCampaign) =>
    `${c.name} (${c.status}): ${c.peopleFound} discovered · ${c.messagesSent} sent · ${c.repliesReceived} ${c.repliesReceived === 1 ? 'reply' : 'replies'} · ${c.awaitingApproval} awaiting your approval`;
  const replyLine = (r: DigestReply) =>
    `${r.personName}${r.companyName ? ` at ${r.companyName}` : ''} — ${r.campaignName}${r.label ? ` · ${r.label.replace(/_/g, ' ')}` : ''}${r.count > 1 ? ` · ${r.count} replies` : ''}`;
  const prospectLink = (r: DigestReply) => `${base}/prospects/${encodeURIComponent(r.personId)}`;
  const foot = footer(base);

  const text = [
    `OutreachGraph · ${digest.date}`,
    digest.workspaceName ? `Workspace: ${digest.workspaceName}` : '',
    'Last 24 hours:',
    '',
    ...counts,
    '',
    digest.summary?.length
      ? `Summary / next steps:\n${digest.summary.map((line) => `  · ${line}`).join('\n')}`
      : '',
    replyRows.length
      ? `Who replied:\n${replyRows.map((r) => `  · ${replyLine(r)} — ${prospectLink(r)}`).join('\n')}\nOpen inbox: ${base}/inbox?filter=all`
      : '',
    moreReplies > 0
      ? `${moreReplies} additional ${moreReplies === 1 ? 'reply' : 'replies'} — open the inbox for all.`
      : '',
    campaignRows.length
      ? `Campaign activity:\n${campaignRows.map((c) => `  · ${campaignLine(c)}`).join('\n')}`
      : '',
    moreCampaigns > 0
      ? `${moreCampaigns} more campaigns — open OutreachGraph for the full list.`
      : '',
    quiet && !digest.campaigns
      ? 'Nothing new came back today. Campaigns are still running.'
      : !digest.campaigns && leadLines.length
        ? `New leads:\n${leadLines.join('\n')}`
        : '',
    digest.notes?.length ? `\nNotes:\n${digest.notes.map((n) => `  · ${n}`).join('\n')}` : '',
    '',
    `${base}/today`,
  ]
    .filter((line) => line !== '')
    .join('\n');

  const html = [
    markHtml(base),
    `<p style="font-size:18px;margin:0 0 4px"><strong>${escapeHtml(digest.date)}</strong></p>`,
    `<p style="margin:0 0 12px;color:#555">${
      digest.workspaceName ? `${escapeHtml(digest.workspaceName)} · ` : ''
    }last 24 hours</p>`,
    '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 16px">',
    digest.campaigns ? '' : row('Sites read', digest.sitesCrawled),
    row('New people', digest.peopleFound),
    row('Messages sent', digest.messagesSent),
    queue
      ? row(
          'Autopilot queue',
          queue.total,
          queue.held > 0 ? `${queue.held} held by a limit` : undefined,
        )
      : '',
    needsYou ? row('Needs you', needsYou.total, networks || undefined) : '',
    !queue && !needsYou ? row('Awaiting approval', digest.awaitingApproval) : '',
    digest.repliesReceived !== undefined ? row('Replies', digest.repliesReceived) : '',
    '</table>',
    digest.summary?.length
      ? `<h2 style="font-size:16px">Summary / next steps</h2><ul>${digest.summary.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
      : '',
    replyRows.length
      ? `<h2 style="font-size:16px">Who replied</h2><ul>${replyRows.map((r) => `<li>${escapeHtml(replyLine(r))} — <a href="${escapeHtml(prospectLink(r))}">Open prospect</a></li>`).join('')}</ul><p><a href="${escapeHtml(`${base}/inbox?filter=all`)}">Open inbox</a></p>`
      : '',
    moreReplies > 0
      ? `<p>${moreReplies} additional ${moreReplies === 1 ? 'reply' : 'replies'} — open the inbox for all.</p>`
      : '',
    campaignRows.length
      ? `<h2 style="font-size:16px">Campaign activity</h2><ul>${campaignRows.map((c) => `<li style="margin-bottom:6px">${escapeHtml(campaignLine(c))}</li>`).join('')}</ul>`
      : '',
    moreCampaigns > 0
      ? `<p>${moreCampaigns} more campaigns — open OutreachGraph for the full list.</p>`
      : '',
    quiet && !digest.campaigns
      ? '<p>Nothing new came back today. Campaigns are still running.</p>'
      : !digest.campaigns && digest.leads.length
        ? `<ul style="list-style:none;padding:0;margin:0 0 16px">${digest.leads
            .map((lead) => {
              const where = [lead.title, lead.companyName].filter(Boolean).join(' at ');
              const score = lead.opportunity !== undefined ? ` <em>[${lead.opportunity}]</em>` : '';
              const sent = lead.sentTo ? ' — written to' : '';
              return (
                `<li style="margin:0 0 8px">${avatarHtml(lead)}` +
                `<a href="${escapeHtml(`${base}/prospects/${lead.personId}`)}">` +
                `${escapeHtml(lead.personName)}</a>` +
                `${where ? ` — ${escapeHtml(where)}` : ''}${score}${sent}</li>`
              );
            })
            .join('')}</ul>`
        : '',
    digest.notes?.length
      ? `<p style="color:#666">${digest.notes.map((n) => escapeHtml(n)).join('<br />')}</p>`
      : '',
    `<p><a href="${escapeHtml(`${base}/today`)}">Open OutreachGraph</a></p>`,
    foot.html,
  ].join('');

  return { to, subject, text: text + foot.text, html };
}

function row(label: string, value: number, note?: string): string {
  return (
    `<tr><td style="padding:2px 16px 2px 0;color:#666">${escapeHtml(label)}</td>` +
    `<td style="padding:2px 0;text-align:right"><strong>${value}</strong>` +
    `${note ? ` <span style="color:#666;font-size:13px">${escapeHtml(note)}</span>` : ''}` +
    '</td></tr>'
  );
}

/**
 * A small round picture before the name, when one is known.
 *
 * Inline styles and fixed dimensions because mail clients honour little else,
 * and `alt=""` because the name follows immediately — a reader with images off
 * loses nothing.
 */
function avatarHtml(lead: DigestLead): string {
  if (!lead.avatarUrl) return '';
  return (
    `<img src="${escapeHtml(lead.avatarUrl)}" alt="" width="32" height="32" ` +
    'style="width:32px;height:32px;border-radius:16px;object-fit:cover;vertical-align:middle;' +
    'margin-right:8px;border:0" />'
  );
}

function networkName(network: string): string {
  switch (network) {
    case 'linkedin':
      return 'LinkedIn';
    case 'x':
      return 'X';
    case 'github':
      return 'GitHub';
    case 'bluesky':
      return 'Bluesky';
    case 'mastodon':
      return 'Mastodon';
    default:
      return network;
  }
}
