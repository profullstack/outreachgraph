/**
 * What the hosted server (`/mcp`, used from ChatGPT and claude.ai) offers.
 *
 * The definitions are the ones in `tools.ts`; this file only chooses among
 * them. It is a list of what is in rather than what is out, so a tool added to
 * the local server never reaches a chat app by accident.
 *
 * Left out on purpose, because of what they could do here:
 *
 *   - `allow_screened_lead` lifts the hold lead screening put on an address.
 *   - `run_planner`, `set_planner` start plays across every product at once.
 *   - `add_webhook`, `rotate_webhook_secret` and the other webhook tools: an
 *     endpoint is a standing copy of every reply sent elsewhere, and the
 *     response carries a signing secret. A chat that has just read a
 *     stranger's email is the wrong place to create one.
 *   - `publish_openprofile`, `update_openprofile` publish a page about a person.
 *   - `redeem_credit_code`, `create_invite`, the intro tools: account matters,
 *     and an accepted intro gives away the account's own email address.
 *
 * The rest (ideas, content radar, link posts, job posts, grids, audience) are
 * out only to keep the list short enough for a model to choose well from. The
 * chain here is campaigns, outreach, replies, sales.
 */

import { TOOLS, type ToolDefinition } from './tools';

export interface HostedTool {
  readonly tool: ToolDefinition;
  readonly inputSchema: Record<string, unknown>;
  /** Arguments the hosted server never forwards. */
  readonly omit: readonly string[];
}

const HOSTED = [
  'whoami',
  // campaigns
  'list_products',
  'get_product_brain',
  'set_product_brain',
  'set_product_demo',
  'list_campaigns',
  'get_campaign',
  'get_analytics',
  'create_campaign',
  'start_product_campaigns',
  'batch_status',
  'set_campaign_status',
  'list_workflows',
  'get_workflow',
  'dry_run_workflow',
  'list_workflow_runs',
  'create_workflow',
  'edit_workflow',
  'publish_workflow',
  'run_workflow',
  'pause_workflow',
  'resume_workflow',
  'cancel_workflow_run',
  // the people in them
  'find_prospects',
  'get_signals',
  'add_prospect',
  'add_leads_to_campaign',
  'get_import_report',
  'list_screened_leads',
  'preview_imported_leads',
  'pick_imported_leads',
  'enrich_campaign_leads',
  'get_lead_enrichment',
  'get_campaign_accounts',
  'get_list_health',
  'get_site_audit',
  'list_buyer_leads',
  'create_buyer_lead_monitor',
  'update_buyer_lead_monitor',
  'scan_buyer_lead_monitor',
  'draft_buyer_lead_reply',
  'update_buyer_lead',
  'buyer_reply_attribution',
  // outreach
  'list_recommendations',
  'check_policy',
  'draft_message',
  'approve',
  'skip_recommendation',
  'share_link',
  'list_cadences',
  'get_cadence',
  'create_cadence',
  'get_ab_results',
  'list_senders',
  'list_mailboxes',
  'check_mailbox_dns',
  'suppress',
  // replies
  'list_inbox',
  'get_thread',
  'reply_to_thread',
  'save_inbox_follow_up',
  // sales
  'crm_summary',
  'crm_sync',
  'list_deals',
  'get_deal',
  'save_deal',
  'log_activity',
  'list_reminders',
  'add_reminder',
  'complete_reminder',
  'get_booking_page',
  'list_bookings',
  'cancel_booking',
  'customers_behind',
] as const;

/**
 * Arguments that switch off a per-message check. The API refuses them from a
 * connected chat app as well (`refuseUnattended`); leaving them out of the
 * schema is so a model is not offered something that will be refused.
 */
const OMIT: Readonly<Record<string, readonly string[]>> = {
  start_product_campaigns: ['autopilot'],
  add_leads_to_campaign: ['allowFlagged'],
  create_cadence: ['status'],
};

function without(schema: Record<string, unknown>, omit: readonly string[]) {
  if (omit.length === 0) return schema;
  const properties = Object.fromEntries(
    Object.entries((schema.properties ?? {}) as Record<string, unknown>).filter(
      ([key]) => !omit.includes(key),
    ),
  );
  return { ...schema, properties };
}

export const HOSTED_TOOLS: readonly HostedTool[] = HOSTED.map((name) => {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`hosted tool ${name} is not defined`);
  const omit = OMIT[name] ?? [];
  return { tool, omit, inputSchema: without(tool.inputSchema, omit) };
});
