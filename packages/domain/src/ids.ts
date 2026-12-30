/**
 * Prefixed identifiers.
 *
 * Every entity uses a human-readable prefix so an id is self-describing in
 * logs, API payloads and audit events (PRD §9.1, §9.2, §11.1, §13.2).
 */

export const ID_PREFIXES = {
  organization: 'org',
  workspace: 'wsp',
  user: 'usr',
  session: 'ses',
  offering: 'off',
  voiceProfile: 'voi',
  campaign: 'cmp',
  company: 'co',
  person: 'per',
  socialIdentity: 'sid',
  // A profile the company published about itself, not one belonging to a
  // person — a distinct prefix so the two can never be confused in a log line.
  companyIdentity: 'cid',
  identityEvidence: 'evd',
  // A proposed personal address, which is a claim awaiting a decision rather
  // than an identity. It only becomes a `sid` once a human confirms it.
  emailCandidate: 'emc',
  identityCandidate: 'idc',
  providerRecord: 'prv',
  fieldProvenance: 'fpv',
  sourceDocument: 'src',
  signal: 'sig',
  score: 'scr',
  recommendation: 'rec',
  draft: 'drf',
  approval: 'apr',
  action: 'act',
  interaction: 'int',
  videoAsset: 'vid',
  integration: 'itg',
  integrationAccount: 'ita',
  // One thing that happened to a sending account — a bounce, an auth failure —
  // kept so its health can be judged over a window rather than on one event.
  senderEvent: 'sev',
  suppression: 'sup',
  privacyRequest: 'pri',
  deletionJob: 'del',
  job: 'job',
  policyRule: 'pol',
  usageEvent: 'usg',
  creditLedgerEntry: 'crd',
  creditPurchase: 'cpu',
  // A payment for one prepaid plan term, and the billing account it sets.
  planPurchase: 'plp',
  billingAccount: 'bil',
  contactImport: 'imp',
  contactImportReject: 'rej',
  personEmail: 'pem',
  auditEvent: 'aud',
  stageEvent: 'stg',
  // A decided A/B test on a cadence step.
  abResult: 'abr',
  // One play the Outreach Planner launched for one product in one month.
  plannerRun: 'plr',
  // One headline or event page a list source took.
  listSourceItem: 'lsi',
  notification: 'ntf',
  socialPost: 'spo',
  workflowEvent: 'wfe',
  // A tracked link's id is the token in the URL a prospect clicks, so it is
  // public by construction. The 26 characters of base32 randomness are what
  // keep it unguessable — a short or sequential token would let anyone
  // enumerate who a workspace has written to.
  trackedLink: 'tlk',
  apiKey: 'key',
  // A chat app registered at /mcp, and one person's connection to it.
  mcpClient: 'mcc',
  mcpGrant: 'mcg',
  unsubscribe: 'uns',
  linkClick: 'clk',
  // Public for the same reason a tracked link's id is: it is the token in the
  // image URL.
  openPixel: 'opx',
  emailOpen: 'eop',
  cadence: 'cad',
  cadenceStep: 'cst',
  enrollment: 'enr',
  cadenceRun: 'crn',
  researchGrid: 'grd',
  gridQuestion: 'gqn',
  gridCell: 'gcl',
  termExpansion: 'tex',
  rule: 'rul',
  ruleRun: 'rrn',
  invitation: 'inv',
  linkedinConnection: 'lic',
  // Outbound webhooks. The event id travels in every delivery so a receiver
  // can drop the duplicate a retry produces; the endpoint and delivery ids
  // are ours, for the log.
  webhookEndpoint: 'whk',
  webhookDelivery: 'whd',
  webhookEvent: 'evt',
  // Watching the workspace's own audience: the watch, and one recorded act.
  audienceWatch: 'awt',
  audienceEngagement: 'aen',
  // A job posting the workspace is working from, and a person found behind it.
  jobPost: 'jbp',
  jobPostContact: 'jpc',
  // One warm-up network message, and the token its X-OG-Warmup header carries.
  warmupMessage: 'wum',
  warmupToken: 'wut',
  // The Idea Generator: a product people keep asking for, and one post that asked.
  idea: 'ida',
  ideaAsk: 'iak',
  // Buyer leads: a brand's community monitor, and one post it matched.
  leadMonitor: 'lmn',
  communityLead: 'cld',
  // A visit, signup or sale the pixel traced back to a lead's reply.
  leadConversion: 'lcv',
  // A post about a link, drafted for one network and posted by a person.
  linkPost: 'lpo',
  // A piece of founder content in the workspace content studio.
  contentDraft: 'cod',
  // The Content Radar: a post worth learning from, an account followed, a Studio asset.
  contentReference: 'crf',
  contentFollow: 'cfl',
  contentAsset: 'cas',
  // A custom workflow (PRD-ECO §14) and one execution of it.
  workflow: 'wfl',
  workflowRun: 'wfr',
  // Introductions between members (PRD §38): the card a person shows the pool,
  // and one request from one member to another. The card has its own id so a
  // match never has to carry a user id.
  introCard: 'itp',
  introRequest: 'itr',
  // CRM + scheduling (PRD §39).
  crmDeal: 'dea',
  crmActivity: 'cac',
  crmReminder: 'rem',
  bookingPage: 'bkp',
  booking: 'bkg',
} as const;

export type EntityKind = keyof typeof ID_PREFIXES;

/** `per_9x3k...` — prefix, underscore, then 26 chars of base32 randomness. */
export type PrefixedId<K extends EntityKind = EntityKind> = `${(typeof ID_PREFIXES)[K]}_${string}`;

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'; // Crockford base32, no i/l/o/u
const RANDOM_LEN = 26;

/**
 * Generates a prefixed id.
 *
 * `randomBytes` is injectable so tests and the deterministic fixture provider
 * produce stable ids without stubbing globals.
 */
export function newId<K extends EntityKind>(
  kind: K,
  randomBytes: (n: number) => Uint8Array = defaultRandomBytes,
): PrefixedId<K> {
  const bytes = randomBytes(RANDOM_LEN);
  let out = '';
  for (let i = 0; i < RANDOM_LEN; i += 1) {
    out += ALPHABET[bytes[i]! % ALPHABET.length];
  }
  return `${ID_PREFIXES[kind]}_${out}` as PrefixedId<K>;
}

function defaultRandomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** Narrowing guard for trust boundaries: API input, provider payloads. */
export function isId<K extends EntityKind>(kind: K, value: unknown): value is PrefixedId<K> {
  if (typeof value !== 'string') return false;
  const prefix = `${ID_PREFIXES[kind]}_`;
  if (!value.startsWith(prefix)) return false;
  const rest = value.slice(prefix.length);
  return rest.length > 0 && [...rest].every((c) => ALPHABET.includes(c));
}

export function assertId<K extends EntityKind>(kind: K, value: unknown): PrefixedId<K> {
  if (!isId(kind, value)) {
    throw new TypeError(`expected a ${ID_PREFIXES[kind]}_ id, received ${String(value)}`);
  }
  return value;
}
