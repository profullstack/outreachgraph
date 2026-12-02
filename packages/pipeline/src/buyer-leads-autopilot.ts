/**
 * Buyer-lead autopilot: the steps that used to wait on a person.
 *
 *   provision  every real product with a URL gets a monitor, with keywords,
 *              subreddits and pain phrases suggested by the model.
 *   retune     a monitor whose keywords cannot match (descriptive phrases of
 *              four words or more) or whose last scan read nothing gets fresh
 *              ones from the model, at most once a week.
 *   draft      every new lead over its monitor's floor gets a reply drafted,
 *              so a person only has to read and post it.
 *
 * Bounded per tick so a workspace with fifty products is a trickle of model
 * calls, not a burst. Posting stays with a person: nothing here posts to a
 * community.
 */

import { suggestMonitor, suggestPainPhrases, type TextModel } from '@outreachgraph/ai';
import { now, queryAll, type Client } from '@outreachgraph/db';
import {
  cleanKeywords,
  cleanSubreddits,
  createLeadMonitor,
  draftCommunityLeadReply,
  getLeadMonitor,
  updateLeadMonitor,
  type LeadMonitor,
} from './community-leads';

const DAY_MS = 86_400_000;
const RETUNE_EVERY_MS = 7 * DAY_MS;
const PLACEHOLDERS = ['Unconfigured offering', 'Your offering'];

export interface LeadAutopilotDeps {
  readonly db: Client;
  readonly model?: TextModel | undefined;
  readonly now?: Date | undefined;
}

/** A keyword that can never match: posts do not contain descriptive phrases verbatim. */
export function unmatchable(keyword: string): boolean {
  return keyword.trim().split(/\s+/).length > 3;
}

/** Creates a monitor for up to `limit` products that have none. Returns the new monitor ids. */
export async function provisionLeadMonitors(
  deps: LeadAutopilotDeps,
  options: { readonly limit?: number } = {},
): Promise<string[]> {
  if (!deps.model) return [];
  const rows = await queryAll<{ id: string; workspace_id: string }>(
    deps.db,
    `SELECT o.id, o.workspace_id FROM offerings o
      WHERE o.url IS NOT NULL AND o.url <> '' AND o.name NOT IN (?, ?)
        AND NOT EXISTS (SELECT 1 FROM lead_monitors m WHERE m.offering_id = o.id)
      ORDER BY o.created_at ASC LIMIT ?`,
    [...PLACEHOLDERS, options.limit ?? 3],
  );
  const created: string[] = [];
  for (const row of rows) {
    try {
      const monitor = await createLeadMonitor(
        { db: deps.db, model: deps.model },
        row.workspace_id,
        { offeringId: row.id },
      );
      await markTuned(deps.db, monitor.id, deps.now);
      created.push(monitor.id);
    } catch (error) {
      console.log(`lead autopilot: no monitor for ${row.id}: ${(error as Error).message}`);
    }
  }
  return created;
}

async function markTuned(db: Client, id: string, at?: Date): Promise<void> {
  await db.execute({
    sql: 'UPDATE lead_monitors SET tuned_at = ? WHERE id = ?',
    args: [(at ?? new Date()).toISOString(), id],
  });
}

/** Whether a monitor needs new keywords. */
export function needsRetune(
  monitor: Pick<LeadMonitor, 'keywords' | 'lastResult' | 'lastScannedAt'>,
  tunedAt: string | null,
  at: Date,
): boolean {
  if (tunedAt && at.getTime() - Date.parse(tunedAt) < RETUNE_EVERY_MS) return false;
  if (monitor.keywords.length === 0 || monitor.keywords.some(unmatchable)) return true;
  return Boolean(monitor.lastScannedAt) && (monitor.lastResult?.read ?? 0) === 0;
}

/** Rewrites keywords, subreddits and pain phrases for up to `limit` monitors that need it. */
export async function retuneLeadMonitors(
  deps: LeadAutopilotDeps,
  options: { readonly limit?: number } = {},
): Promise<string[]> {
  if (!deps.model) return [];
  const at = deps.now ?? new Date();
  const rows = await queryAll<{ id: string; workspace_id: string; tuned_at: string | null }>(
    deps.db,
    `SELECT id, workspace_id, tuned_at FROM lead_monitors
      WHERE enabled = 1 AND (tuned_at IS NULL OR tuned_at < ?)
      ORDER BY COALESCE(tuned_at, '') ASC LIMIT 50`,
    [new Date(at.getTime() - RETUNE_EVERY_MS).toISOString()],
  );
  const tuned: string[] = [];
  for (const row of rows) {
    if (tuned.length >= (options.limit ?? 2)) break;
    const monitor = await getLeadMonitor(deps.db, row.workspace_id, row.id);
    if (!monitor || !needsRetune(monitor, row.tuned_at, at)) continue;
    const brand = { name: monitor.name, url: monitor.url, description: monitor.description };
    try {
      const suggestion = await suggestMonitor(deps.model, brand);
      const keywords = cleanKeywords(suggestion?.keywords ?? []).filter((k) => !unmatchable(k));
      const subreddits = cleanSubreddits(suggestion?.subreddits ?? []);
      const painPhrases = await suggestPainPhrases(deps.model, brand).catch(() => []);
      if (keywords.length > 0) {
        await updateLeadMonitor(deps.db, row.workspace_id, row.id, {
          keywords,
          ...(subreddits.length > 0 ? { subreddits } : {}),
          ...(painPhrases.length > 0 ? { painPhrases } : {}),
        });
        tuned.push(row.id);
      }
    } catch (error) {
      console.log(`lead autopilot: retune failed for ${row.id}: ${(error as Error).message}`);
    }
    // Marked either way, so a model that cannot help is not asked again every tick.
    await markTuned(deps.db, row.id, at);
  }
  return tuned;
}

/** Drafts replies for up to `limit` fresh leads over their monitor's floor. */
export async function autoDraftLeadReplies(
  deps: LeadAutopilotDeps,
  options: { readonly limit?: number } = {},
): Promise<string[]> {
  if (!deps.model) return [];
  const at = deps.now ?? new Date();
  const rows = await queryAll<{ id: string; workspace_id: string }>(
    deps.db,
    `SELECT l.id, l.workspace_id FROM community_leads l
       JOIN lead_monitors m ON m.id = l.monitor_id
      WHERE l.status = 'new' AND l.judged = 1 AND l.reply_draft IS NULL
        AND l.intent >= m.min_intent AND l.created_at >= ?
      ORDER BY l.intent DESC, l.created_at DESC LIMIT ?`,
    [new Date(at.getTime() - 3 * DAY_MS).toISOString(), options.limit ?? 10],
  );
  const drafted: string[] = [];
  for (const row of rows) {
    try {
      const lead = await draftCommunityLeadReply(
        { db: deps.db, model: deps.model },
        row.workspace_id,
        row.id,
      );
      if (lead?.replyDraft) drafted.push(row.id);
    } catch (error) {
      // A refusal leaves the draft empty; mark it so the next tick moves on.
      console.log(`lead autopilot: no draft for ${row.id}: ${(error as Error).message}`);
      await deps.db.execute({
        sql: "UPDATE community_leads SET reply_draft = '', updated_at = ? WHERE id = ? AND reply_draft IS NULL",
        args: [now(), row.id],
      });
    }
  }
  return drafted;
}
