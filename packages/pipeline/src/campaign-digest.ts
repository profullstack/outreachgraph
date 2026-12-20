/** Read campaign-only activity and turn it into an actionable, factual digest. */
import type { TextModel } from '@outreachgraph/ai';
import type { Client } from '@outreachgraph/db';
import { queryAll } from '@outreachgraph/db';
import { AUTOMATED_REPLY_LABELS, OUTBOUND_ACTION_KINDS, isReplyLabel } from '@outreachgraph/domain';
import type { DigestCampaign, DigestReply } from '@outreachgraph/email';

const outbound = OUTBOUND_ACTION_KINDS.map(() => '?').join(', ');
const automated = AUTOMATED_REPLY_LABELS.map(() => '?').join(', ');
const replyWhere = `direction = 'inbound' AND state IN ('replied', 'responded')
  AND (reply_label IS NULL OR reply_label NOT IN (${automated}))`;

export async function loadCampaignDigest(
  db: Client,
  workspaceId: string,
  since: string,
  until: string,
): Promise<{ campaigns: DigestCampaign[]; replies: DigestReply[] }> {
  // Campaign and every event are explicitly scoped: do not infer campaign
  // membership from a shared person or company profile.
  const campaigns = await queryAll<{
    id: string;
    name: string;
    status: string;
    found: number;
    sent: number;
    replies: number;
    pending: number;
  }>(
    db,
    `WITH found AS (
      SELECT campaign_id, COUNT(DISTINCT person_id) AS n FROM lead_stage_events
      WHERE workspace_id = ? AND to_status = 'discovered' AND occurred_at >= ? AND occurred_at <= ?
      GROUP BY campaign_id
    ), sent AS (
      SELECT r.campaign_id, COUNT(*) AS n FROM actions a
      JOIN recommendations r ON r.id = a.recommendation_id AND r.workspace_id = a.workspace_id
      WHERE a.workspace_id = ? AND a.status = 'completed' AND a.kind IN (${outbound})
        AND a.executed_at >= ? AND a.executed_at <= ?
      GROUP BY r.campaign_id
    ), replies AS (
      SELECT campaign_id, COUNT(*) AS n FROM interactions
      WHERE workspace_id = ? AND ${replyWhere} AND occurred_at >= ? AND occurred_at <= ?
      GROUP BY campaign_id
    ), pending AS (
      SELECT r.campaign_id, COUNT(*) AS n FROM recommendations r
      JOIN campaigns c ON c.id = r.campaign_id AND c.workspace_id = r.workspace_id
      WHERE r.workspace_id = ? AND r.status = 'pending' AND r.action IN (${outbound})
        AND NOT (r.action = 'send_email' AND r.network = 'email' AND c.approval_mode = 'trusted_automation'
          AND c.status != 'archived')
      GROUP BY r.campaign_id
    )
    SELECT c.id, c.name, c.status, COALESCE(f.n, 0) AS found, COALESCE(s.n, 0) AS sent,
      COALESCE(r.n, 0) AS replies, COALESCE(p.n, 0) AS pending
    FROM campaigns c LEFT JOIN found f ON f.campaign_id = c.id
      LEFT JOIN sent s ON s.campaign_id = c.id LEFT JOIN replies r ON r.campaign_id = c.id
      LEFT JOIN pending p ON p.campaign_id = c.id
    WHERE c.workspace_id = ? AND (c.status != 'archived' OR COALESCE(f.n, 0) + COALESCE(s.n, 0) + COALESCE(r.n, 0) > 0)
    ORDER BY COALESCE(r.n, 0) DESC, COALESCE(p.n, 0) DESC, c.name, c.id`,
    [
      workspaceId,
      since,
      until,
      workspaceId,
      ...OUTBOUND_ACTION_KINDS,
      since,
      until,
      workspaceId,
      ...AUTOMATED_REPLY_LABELS,
      since,
      until,
      workspaceId,
      ...OUTBOUND_ACTION_KINDS,
      workspaceId,
    ],
  );

  // No message body, address, subject, or quoted text is copied into the email
  // or sent to a model. The inbox is the authenticated source of the conversation.
  const replies = await queryAll<{
    person_id: string;
    person_name: string;
    company_name: string | null;
    campaign_name: string;
    label: string | null;
    n: number;
  }>(
    db,
    `WITH recent AS (
      SELECT person_id, campaign_id, reply_label, occurred_at,
        COUNT(*) OVER (PARTITION BY person_id, campaign_id) AS n,
        ROW_NUMBER() OVER (PARTITION BY person_id, campaign_id ORDER BY occurred_at DESC, id DESC) AS rn
      FROM interactions WHERE workspace_id = ? AND ${replyWhere} AND occurred_at >= ? AND occurred_at <= ?
    )
    SELECT r.person_id, p.display_name AS person_name, co.name AS company_name, c.name AS campaign_name,
      r.reply_label AS label, r.n
    FROM recent r JOIN campaigns c ON c.id = r.campaign_id AND c.workspace_id = ?
      JOIN people p ON p.id = r.person_id LEFT JOIN companies co ON co.id = p.current_company_id
    WHERE r.rn = 1
    ORDER BY r.occurred_at DESC, r.person_id, r.campaign_id LIMIT 15`,
    [workspaceId, ...AUTOMATED_REPLY_LABELS, since, until, workspaceId],
  );

  return {
    campaigns: campaigns.map((c) => ({
      name: c.name,
      status: c.status,
      peopleFound: Number(c.found),
      messagesSent: Number(c.sent),
      repliesReceived: Number(c.replies),
      awaitingApproval: Number(c.pending),
    })),
    replies: replies.map((r) => ({
      personId: r.person_id,
      personName: r.person_name,
      ...(r.company_name ? { companyName: r.company_name } : {}),
      campaignName: r.campaign_name,
      ...(isReplyLabel(r.label) ? { label: r.label } : {}),
      count: Number(r.n),
    })),
  };
}

type Focus = 'replies' | 'approvals' | 'discoveries' | 'sending' | 'paused';
interface Candidate {
  readonly campaign: number;
  readonly focus: Focus;
  readonly text: string;
}

/**
 * c0mpute ranks candidate observations rather than generating unchecked claims.
 * Only anonymous campaign numbers, counts and known state are provided. Its
 * selected indices are validated; the words/numbers always come from our data.
 */
export async function campaignSummary(
  campaigns: readonly DigestCampaign[],
  model?: TextModel,
): Promise<string[]> {
  if (!campaigns.length) return ['No campaigns yet. Create a campaign to begin discovery.'];
  const candidates: Candidate[] = [];
  for (const [campaign, c] of campaigns.slice(0, 20).entries()) {
    const name = c.name;
    if (c.repliesReceived > 0) {
      candidates.push({
        campaign,
        focus: 'replies',
        text: `${name}: ${c.repliesReceived} new human ${c.repliesReceived === 1 ? 'reply' : 'replies'}. Review the inbox.`,
      });
    }
    if (c.awaitingApproval > 0 && c.status !== 'archived' && c.status !== 'paused') {
      candidates.push({
        campaign,
        focus: 'approvals',
        text: `${name}: ${c.awaitingApproval} outreach ${c.awaitingApproval === 1 ? 'item needs' : 'items need'} your approval.`,
      });
    }
    if (c.peopleFound > 0) {
      candidates.push({
        campaign,
        focus: 'discoveries',
        text: `${name}: discovered ${c.peopleFound} new ${c.peopleFound === 1 ? 'prospect' : 'prospects'} in the last 24 hours.`,
      });
    }
    if (c.messagesSent > 0) {
      candidates.push({
        campaign,
        focus: 'sending',
        text: `${name}: ${c.messagesSent} outbound ${c.messagesSent === 1 ? 'message' : 'messages'} sent in the last 24 hours.`,
      });
    }
    if (c.status === 'paused') {
      candidates.push({
        campaign,
        focus: 'paused',
        text: `${name}: paused; review its settings before resuming.`,
      });
    }
  }

  if (!candidates.length) return ['No new campaign activity in the last 24 hours.'];
  // The fallback always prioritizes actual replies, then pending approvals.
  const priority: Record<Focus, number> = {
    replies: 0,
    approvals: 1,
    paused: 2,
    discoveries: 3,
    sending: 4,
  };
  candidates.sort((a, b) => priority[a.focus] - priority[b.focus]);
  const fallback = candidates.slice(0, 3).map((c) => c.text);

  if (!model) return fallback;
  try {
    const result = await model.generate({
      system:
        'Choose up to three of the available observations to prioritize for a daily outreach campaign summary. Prioritize human replies, then approval blockers. Return ONLY a JSON array of unique zero-based observation indices. No prose. Do not invent observations.',
      user: JSON.stringify({
        campaigns: campaigns
          .slice(0, 20)
          .map(({ status, peopleFound, messagesSent, repliesReceived, awaitingApproval }) => ({
            status,
            peopleFound,
            messagesSent,
            repliesReceived,
            awaitingApproval,
          })),
        observations: candidates.map(({ campaign, focus }) => ({ campaign, focus })),
      }),
      maxTokens: 64,
    });
    if (result.refused) return fallback;
    const parsed: unknown = JSON.parse(result.text.trim());
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 3) return fallback;
    if (
      !parsed.every(
        (n) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < candidates.length,
      )
    )
      return fallback;
    if (new Set(parsed).size !== parsed.length) return fallback;
    // Never let a model bury actual replies when there are any.
    const firstReply = candidates.findIndex((c) => c.focus === 'replies');
    if (firstReply >= 0 && !parsed.some((n) => candidates[n]?.focus === 'replies')) return fallback;
    return parsed.map((n) => candidates[n]!.text);
  } catch {
    return fallback;
  }
}
