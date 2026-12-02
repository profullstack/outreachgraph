/**
 * Reply attribution: from a buyer-lead reply to the visit, signup and sale.
 *
 *   tag      every link to the product in a drafted reply carries
 *            `og_ref=og.<lead id>`, plus UTM tags where the network has room, so
 *            the product's own analytics see where the visit came from too.
 *   pixel    a small script on the product's site (`/api/v1/public/buyers/px.js`)
 *            reads the tag on landing, keeps it in the visitor's browser and
 *            reports a visit; `og('signup')` and `og('purchase', 49)` report
 *            the rest. Each event counts once per visitor per lead.
 *   report   per lead and per workspace: replies, visits, signups, purchases.
 *
 * The tag is the lead id, which is opaque: it names no person and no product.
 * Anyone can send an event for a ref they have seen in a link, which is the
 * same trust as any analytics pixel; the dedupe stops a reload or a loop from
 * inflating a count.
 */

import { createHash } from 'node:crypto';
import { fitReply, replyLimitFor } from '@outreachgraph/ai';
import { now, queryAll, queryOne, type Client } from '@outreachgraph/db';
import { newId } from '@outreachgraph/domain';

export const CONVERSION_EVENTS = ['visit', 'signup', 'purchase'] as const;
export type ConversionEvent = (typeof CONVERSION_EVENTS)[number];

const REF_PREFIX = 'og.';

/** The tag a reply's links carry for one lead. */
export function leadRef(leadId: string): string {
  return `${REF_PREFIX}${leadId}`;
}

/** The lead id in a tag, or undefined for anything that is not one of ours. */
export function parseLeadRef(ref: string | null | undefined): string | undefined {
  const value = ref?.trim() ?? '';
  if (!value.startsWith(REF_PREFIX)) return undefined;
  const id = value.slice(REF_PREFIX.length);
  return /^cld_[A-Za-z0-9]{8,40}$/.test(id) ? id : undefined;
}

function bareHost(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return undefined;
  }
}

/**
 * Tags every link to the product's own site in `text`. Links elsewhere (the
 * demo video on YouTube, a doc someone else wrote) are left alone: the pixel
 * only runs on the product's site, so a tag anywhere else measures nothing.
 *
 * On networks with a hard length limit only the `ref` goes on, and the reply
 * is refitted so the tag never pushes it over.
 */
export function tagReplyLinks(
  text: string,
  options: {
    readonly productUrl?: string | undefined;
    readonly leadId: string;
    readonly source: string;
  },
): string {
  const host = options.productUrl ? bareHost(options.productUrl) : undefined;
  if (!host) return text;
  const limit = replyLimitFor(options.source);
  const tagged = text.replace(/https?:\/\/[^\s)<>"']+/g, (match) => {
    const trailing = /[.,;:!?]+$/.exec(match)?.[0] ?? '';
    const raw = trailing ? match.slice(0, -trailing.length) : match;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return match;
    }
    if (url.hostname.toLowerCase().replace(/^www\./, '') !== host) return match;
    if (url.searchParams.has('og_ref')) return match;
    url.searchParams.set('og_ref', leadRef(options.leadId));
    if (!limit) {
      url.searchParams.set('utm_source', options.source);
      url.searchParams.set('utm_medium', 'community_reply');
      url.searchParams.set('utm_campaign', 'outreachgraph');
    }
    return `${url.toString()}${trailing}`;
  });
  return limit ? fitReply(tagged, limit) : tagged;
}

/** A visitor id from the pixel, hashed so the raw value is never stored. */
export function visitorKey(raw: string): string {
  return createHash('sha256').update(raw.slice(0, 200)).digest('hex').slice(0, 32);
}

export interface ConversionInput {
  readonly ref: string;
  readonly event: string;
  /** The pixel's per-browser id. */
  readonly visitor: string;
  /** Purchase value in the site's currency units (dollars), when known. */
  readonly value?: number | undefined;
}

export type ConversionOutcome =
  | { readonly recorded: true; readonly leadId: string; readonly event: ConversionEvent }
  | { readonly recorded: false; readonly reason: 'unknown_ref' | 'bad_event' | 'duplicate' };

/**
 * Records one pixel event against the lead its ref names. A repeat of the
 * same event by the same visitor for the same lead is a no-op.
 */
export async function recordLeadConversion(
  db: Client,
  input: ConversionInput,
): Promise<ConversionOutcome> {
  if (!(CONVERSION_EVENTS as readonly string[]).includes(input.event)) {
    return { recorded: false, reason: 'bad_event' };
  }
  const event = input.event as ConversionEvent;
  const leadId = parseLeadRef(input.ref);
  if (!leadId || !input.visitor.trim()) return { recorded: false, reason: 'unknown_ref' };
  const lead = await queryOne<{ workspace_id: string }>(
    db,
    'SELECT workspace_id FROM community_leads WHERE id = ?',
    [leadId],
  );
  if (!lead) return { recorded: false, reason: 'unknown_ref' };
  const visitor = visitorKey(input.visitor);
  const known = await queryOne<{ id: string }>(
    db,
    'SELECT id FROM lead_conversions WHERE lead_id = ? AND event = ? AND visitor = ?',
    [leadId, event, visitor],
  );
  if (known) return { recorded: false, reason: 'duplicate' };
  const cents =
    event === 'purchase' && input.value !== undefined && Number.isFinite(input.value)
      ? Math.max(0, Math.min(100_000_000, Math.round(input.value * 100)))
      : null;
  await db.execute({
    sql: `INSERT INTO lead_conversions (id, workspace_id, lead_id, event, value_cents, visitor, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (lead_id, event, visitor) DO NOTHING`,
    args: [newId('leadConversion'), lead.workspace_id, leadId, event, cents, visitor, now()],
  });
  return { recorded: true, leadId, event };
}

export interface LeadConversionCounts {
  readonly visits: number;
  readonly signups: number;
  readonly purchases: number;
  /** Sum of purchase values, in cents. */
  readonly revenueCents: number;
}

export interface AttributionSummary extends LeadConversionCounts {
  /** Leads marked replied: the replies that went out. */
  readonly replies: number;
  readonly since: string;
}

/** Counts per lead, for the leads given. Leads with no events are absent. */
export async function conversionsForLeads(
  db: Client,
  workspaceId: string,
  leadIds: readonly string[],
): Promise<Map<string, LeadConversionCounts>> {
  const out = new Map<string, LeadConversionCounts>();
  if (leadIds.length === 0) return out;
  const rows = await queryAll<{ lead_id: string; event: string; n: number; cents: number | null }>(
    db,
    `SELECT lead_id, event, COUNT(*) AS n, SUM(value_cents) AS cents FROM lead_conversions
      WHERE workspace_id = ? AND lead_id IN (${leadIds.map(() => '?').join(', ')})
      GROUP BY lead_id, event`,
    [workspaceId, ...leadIds],
  );
  for (const row of rows) {
    const cur = out.get(row.lead_id) ?? { visits: 0, signups: 0, purchases: 0, revenueCents: 0 };
    const n = Number(row.n);
    out.set(row.lead_id, {
      visits: cur.visits + (row.event === 'visit' ? n : 0),
      signups: cur.signups + (row.event === 'signup' ? n : 0),
      purchases: cur.purchases + (row.event === 'purchase' ? n : 0),
      revenueCents: cur.revenueCents + (row.event === 'purchase' ? Number(row.cents ?? 0) : 0),
    });
  }
  return out;
}

/** The workspace's reply-to-revenue line over the last `days`. */
export async function attributionSummary(
  db: Client,
  workspaceId: string,
  options: { readonly days?: number | undefined; readonly now?: Date | undefined } = {},
): Promise<AttributionSummary> {
  const days = Math.min(Math.max(options.days ?? 30, 1), 365);
  const since = new Date((options.now ?? new Date()).getTime() - days * 86_400_000).toISOString();
  const replied = await queryOne<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM community_leads
      WHERE workspace_id = ? AND status = 'replied' AND updated_at >= ?`,
    [workspaceId, since],
  );
  const rows = await queryAll<{ event: string; n: number; cents: number | null }>(
    db,
    `SELECT event, COUNT(*) AS n, SUM(value_cents) AS cents FROM lead_conversions
      WHERE workspace_id = ? AND created_at >= ? GROUP BY event`,
    [workspaceId, since],
  );
  const count = (event: string): number => Number(rows.find((row) => row.event === event)?.n ?? 0);
  return {
    replies: Number(replied?.n ?? 0),
    visits: count('visit'),
    signups: count('signup'),
    purchases: count('purchase'),
    revenueCents: Number(rows.find((row) => row.event === 'purchase')?.cents ?? 0),
    since,
  };
}

/**
 * The pixel, served from `/api/v1/public/buyers/px.js`. Plain ES5 so it runs on any
 * site; no cookies, no fingerprinting: a random id in localStorage, and the
 * ref the visitor landed with.
 *
 *   <script async src="https://outreachgraph.com/api/v1/public/buyers/px.js"></script>
 *   og('signup');            // after a signup
 *   og('purchase', 49);      // after a purchase, with its value
 */
export function pixelScript(origin: string): string {
  const endpoint = `${origin.replace(/\/+$/, '')}/api/v1/public/buyers/px`;
  return `(function(){
var E=${JSON.stringify(endpoint)},K='og_ref',V='og_vid',s;
try{s=window.localStorage;}catch(e){s=null;}
function get(k){try{return s?s.getItem(k):null;}catch(e){return null;}}
function put(k,v){try{if(s)s.setItem(k,v);}catch(e){}}
var q=new URLSearchParams(location.search).get('og_ref');
if(q&&q.indexOf('og.')===0){put(K,q);}
var vid=get(V);if(!vid){vid=Math.random().toString(36).slice(2)+Date.now().toString(36);put(V,vid);}
function send(ev,value){var ref=get(K);if(!ref)return;
var body=JSON.stringify({ref:ref,event:ev,visitor:vid,value:value});
if(navigator.sendBeacon){navigator.sendBeacon(E,new Blob([body],{type:'text/plain'}));}
else{fetch(E,{method:'POST',body:body,keepalive:true,mode:'no-cors'});}}
var queued=window.og&&window.og.q?window.og.q:[];
window.og=function(ev,value){send(ev,value);};
if(q&&q.indexOf('og.')===0){send('visit');}
for(var i=0;i<queued.length;i++){send(queued[i][0],queued[i][1]);}
})();`;
}
