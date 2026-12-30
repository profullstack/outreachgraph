/**
 * The tools an agent may drive.
 *
 * The point of this surface is not convenience. It is that **an agent driving
 * these tools cannot be talked into breaking a platform's terms**, and that
 * this is true by construction rather than by prompt.
 *
 * Three properties make it true, and all three live outside this file:
 *
 *   1. Every mutation goes through `/api/v1`, which re-runs the deterministic
 *      policy engine at execution time. No prompt reaches it.
 *   2. The engine fails closed: an unknown (network, action) pair is DENY, so
 *      a novel-sounding request is refused rather than improvised.
 *   3. This process holds no database handle. There is no faster path for a
 *      persuasive caller to be pointed at, because there is no other path.
 *
 * So the honest framing for a tool description is not "please don't automate
 * LinkedIn". It is "no tool here can decide what is automated": an agent can
 * approve a card, and the engine decides at that moment whether it runs.
 * LinkedIn actions run only through the member's own session, which exists
 * only after the workspace owner explicitly accepted LinkedIn's terms risk
 * (`og connect linkedin --accept-linkedin-risk`) — something no tool here can
 * do — and they are then paced and capped. Without that session every
 * LinkedIn action is a hand-off, and `share_link` is what to use instead.
 */

import type { ApiClient } from './client';

export interface ToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  /** True when the tool only reads. Surfaced to the host as a hint. */
  readonly readOnly: boolean;
  run(client: ApiClient, args: Record<string, unknown>): Promise<unknown>;
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function require(args: Record<string, unknown>, key: string): string {
  const value = str(args, key);
  if (!value) throw new Error(`${key} is required`);
  return value;
}

/**
 * A required argument used as one path segment.
 *
 * Encoded, so an id of `x/../api-keys` or `approve-all?` stays one segment and
 * can never turn a call into a call to a different route. `encodeURIComponent`
 * leaves dots alone and a URL parser resolves `..`, so those are refused.
 */
function seg(args: Record<string, unknown>, key: string): string {
  const value = require(args, key);
  if (/^\.+$/.test(value)) throw new Error(`${key} is not an id`);
  return encodeURIComponent(value);
}

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: 'whoami',
    title: 'Who is signed in',
    description:
      'The signed-in person, their role, and the workspace every other tool acts on, by id and ' +
      'name. Call it first when it is unclear which workspace is connected.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/auth/me'),
  },
  {
    name: 'list_products',
    title: 'List products',
    description:
      'The products this workspace sells (offerings), each with its id. Every campaign sells one ' +
      'product; the ids here are the offeringId other tools ask for.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/products'),
  },
  {
    name: 'list_campaigns',
    title: 'List campaigns',
    description:
      'Every campaign with its status (active, paused, archived), approval_mode ' +
      '(draft_and_approve means a person approves each message; trusted_automation means it sends ' +
      'unattended), people found, contacted, replied and cards awaiting approval. Start here to ' +
      'decide what needs work. Active ones come first; total says how many matched. Instructions are ' +
      'in get_campaign.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active', 'paused', 'archived'] },
        q: { type: 'string', description: 'Only campaigns whose name contains this.' },
        limit: { type: 'number', description: 'Maximum to return (default 50, at most 200).' },
      },
    },
    run: async (client, args) => {
      const result = (await client.get('/campaigns')) as { campaigns?: Record<string, unknown>[] };
      const status = str(args, 'status');
      const q = str(args, 'q')?.toLowerCase();
      const matched = (result.campaigns ?? []).filter(
        (campaign) =>
          (!status || campaign.status === status) &&
          (!q ||
            String(campaign.name ?? '')
              .toLowerCase()
              .includes(q)),
      );
      return {
        total: matched.length,
        // The brief is long and get_campaign has it.
        campaigns: matched
          .slice(0, typeof args.limit === 'number' ? Math.min(args.limit, 200) : 50)
          .map(({ brief: _brief, ...campaign }) => campaign),
      };
    },
  },
  {
    name: 'get_campaign',
    title: 'Read one campaign',
    description:
      'One campaign: its product, status, instructions, targeting, daily limit and results so far ' +
      '(contacted, replied and so on).',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { campaignId: { type: 'string' } },
      required: ['campaignId'],
    },
    run: (client, args) => client.get(`/autogtm/campaigns/${seg(args, 'campaignId')}`),
  },
  {
    name: 'get_analytics',
    title: 'Outreach results',
    description:
      'Headline numbers for the workspace: what was sent, replied to and won. Pass campaignId to ' +
      "add that campaign's funnel, stage by stage.",
    readOnly: true,
    inputSchema: { type: 'object', properties: { campaignId: { type: 'string' } } },
    run: (client, args) =>
      client.get(
        '/analytics',
        str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {},
      ),
  },
  {
    name: 'create_campaign',
    title: 'Start a campaign',
    description:
      'Start a campaign from one input: a company website to read, or a plain description of the ' +
      'market ("dental clinics in Ohio with an online shop"). It begins finding and scoring ' +
      'prospects at once, which uses prospect credits. It sends nothing: every message waits in ' +
      'the approval queue until a person approves it.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'A website, or who to look for in plain words.' },
        name: { type: 'string' },
        offeringId: { type: 'string', description: 'The product to sell, from list_products.' },
        sourceUrl: {
          type: 'string',
          description: 'A page the campaign reads on a schedule. Defaults to the product website.',
        },
      },
      required: ['input'],
    },
    run: (client, args) =>
      client.post('/campaigns', {
        input: require(args, 'input'),
        ...(str(args, 'name') ? { name: str(args, 'name') } : {}),
        ...(str(args, 'offeringId') ? { offeringId: str(args, 'offeringId') } : {}),
        ...(str(args, 'sourceUrl') ? { sourceUrl: str(args, 'sourceUrl') } : {}),
      }),
  },
  {
    name: 'set_campaign_status',
    title: 'Pause or resume a campaign',
    description:
      'Pausing stops a campaign finding, scoring and sending. Resuming starts it again under the ' +
      'approval mode it already has, which this tool cannot change.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string' },
        status: { type: 'string', enum: ['active', 'paused'] },
      },
      required: ['campaignId', 'status'],
    },
    run: (client, args) => {
      const status = require(args, 'status');
      if (status !== 'active' && status !== 'paused') {
        throw new Error('status is active or paused');
      }
      if (!client.patch) throw new Error('this client cannot PATCH');
      return client.patch(`/campaigns/${seg(args, 'campaignId')}`, { status });
    },
  },
  {
    name: 'find_prospects',
    title: 'Find prospects',
    description:
      'List prospects in this workspace, most promising first. Returns the opportunity ' +
      'score and its components, so you can explain a ranking rather than assert it.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string', description: 'Restrict to one campaign.' },
        limit: { type: 'number', description: 'Maximum to return (default 25).' },
      },
    },
    run: (client, args) =>
      client.get('/people', {
        ...(str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {}),
        limit: String(typeof args.limit === 'number' ? Math.min(args.limit, 200) : 25),
      }),
  },
  {
    name: 'customers_behind',
    title: 'Customers behind on payments',
    description:
      'Customers who owe this workspace money or whose card was declined, from its connected ' +
      'CoinPay account, grouped by what to do (remind, chase, retry, new card, ...), each with ' +
      'the reason and payment history. Existing customers, not prospects: never add them to ' +
      'outreach. state is not_connected, locked, error or ok.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Skip the 5-minute cache.' },
      },
    },
    run: (client, args) =>
      client.get('/integrations/coinpay/behind', args.refresh === true ? { refresh: '1' } : {}),
  },
  {
    name: 'get_signals',
    title: 'Get signals',
    description:
      'The public evidence collected about one prospect: what they said, where, and when. ' +
      'This is the only material any message about them may cite.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { personId: { type: 'string' } },
      required: ['personId'],
    },
    run: (client, args) => client.get(`/people/${seg(args, 'personId')}/signals`),
  },
  {
    name: 'check_policy',
    title: 'Check what is permitted',
    description:
      'Ask what the product may do on a network before planning anything. The answer comes ' +
      'from a deterministic policy engine, not from a model, and it is re-checked at ' +
      'execution time regardless of what it says now. Use it to plan; do not treat a stale ' +
      'answer as permission.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        recommendationId: {
          type: 'string',
          description: 'The card whose action should be evaluated.',
        },
      },
      required: ['recommendationId'],
    },
    run: (client, args) => client.get(`/recommendations/${seg(args, 'recommendationId')}/share`),
  },
  {
    name: 'list_recommendations',
    title: 'List the approval queue',
    description:
      'Cards waiting for a decision, each naming the prospect, the recipient address, the proposed ' +
      'action, the network, the drafted subject and body, and the policy decision it was generated ' +
      'under. Nothing here has been sent.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'string',
          enum: ['all', 'ready', 'needs_draft', 'research'],
          description: 'ready: a message is written. needs_draft: use draft_message first.',
        },
        limit: { type: 'number', description: 'Maximum to return (default 25, at most 100).' },
      },
    },
    run: (client, args) =>
      client.get('/recommendations', {
        ...(str(args, 'filter') ? { filter: str(args, 'filter') } : {}),
        limit: String(typeof args.limit === 'number' ? Math.min(args.limit, 100) : 25),
      }),
  },
  {
    name: 'skip_recommendation',
    title: 'Skip a card',
    description:
      'Turn one card down so it leaves the approval queue. Nothing is sent. The decision is ' +
      'recorded and the card does not come back.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { recommendationId: { type: 'string' } },
      required: ['recommendationId'],
    },
    run: (client, args) =>
      client.post(`/recommendations/${seg(args, 'recommendationId')}/skip`, {}),
  },
  {
    name: 'draft_message',
    title: 'Draft a message',
    description:
      "Write the message for one card. Every specific claim must appear in that prospect's " +
      'stored evidence; a draft that fails those checks is withheld rather than returned ' +
      'with a warning, so an empty result means "nothing could be said honestly", not an error.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { recommendationId: { type: 'string' } },
      required: ['recommendationId'],
    },
    run: (client, args) =>
      client.post(`/recommendations/${seg(args, 'recommendationId')}/draft`, {}),
  },
  {
    name: 'approve',
    title: 'Approve a card',
    description:
      'Approve one card for sending. The policy engine runs again here against current ' +
      'state — a suppression, a spent rate limit or a flipped flag will refuse an approval ' +
      'that would have been fine an hour ago, and the refusal names the gate.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        recommendationId: { type: 'string' },
        note: { type: 'string', description: 'Why, for the audit trail.' },
      },
      required: ['recommendationId'],
    },
    run: (client, args) =>
      client.post(`/recommendations/${seg(args, 'recommendationId')}/approve`, {
        ...(str(args, 'note') ? { note: str(args, 'note') } : {}),
      }),
  },
  {
    name: 'share_link',
    title: 'Get a prefilled composer link',
    description:
      'For networks the product may not post to — Reddit, X direct messages, and LinkedIn ' +
      'when the workspace has not connected its own LinkedIn session — this returns a link ' +
      'that opens their own composer with the message already written. A person clicks it ' +
      'and posts under their own account. For those cases this is the correct and only way ' +
      'to act; there is no automated path and asking for one will be refused by the policy engine.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        recommendationId: { type: 'string' },
        network: { type: 'string', description: 'linkedin, x, reddit, mastodon, telegram, …' },
      },
      required: ['recommendationId', 'network'],
    },
    run: (client, args) =>
      client.post(`/recommendations/${seg(args, 'recommendationId')}/share`, {
        network: require(args, 'network'),
      }),
  },
  {
    name: 'list_cadences',
    title: 'List plans',
    description:
      'The plans (cadences) in this workspace: ordered touches over time, with how many ' +
      'steps each has and how many prospects are on it.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/cadences'),
  },
  {
    name: 'get_cadence',
    title: 'Read one plan',
    description:
      'One plan’s steps in order: network, action, delay, the condition each step runs ' +
      'under (always, if_connected, if_not_connected, if_no_reply, if_clicked, if_not_clicked) ' +
      'and how long a LinkedIn invitation step waits for acceptance.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { cadenceId: { type: 'string' } },
      required: ['cadenceId'],
    },
    run: (client, args) => client.get(`/cadences/${seg(args, 'cadenceId')}`),
  },
  {
    name: 'get_list_sources',
    title: 'Funding, new leaders and events from the news',
    description:
      'Companies the worker found in the news for your products: newly funded (Series A etc.), ' +
      'newly appointed decision-makers, and conference speaker/sponsor pages. Each was crawled ' +
      'into the product\u2019s signals campaign and its news stored as evidence a draft may use.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['funding', 'leadership', 'event'] },
        limit: { type: 'number' },
      },
    },
    run: (client, args) => {
      const query = new URLSearchParams({
        ...(typeof args.kind === 'string' ? { kind: args.kind } : {}),
        ...(typeof args.limit === 'number' ? { limit: String(args.limit) } : {}),
      }).toString();
      return client.get(`/list-sources${query ? `?${query}` : ''}`);
    },
  },
  {
    name: 'get_planner',
    title: 'The outreach planner this month',
    description:
      'This month in the 12-month outreach planner: quarter, buying mode, benchmark, the plays ' +
      '(e.g. case study to people who opened but never replied, roundtable invite to slow ' +
      'movers, year-end check-ins) and, per product, which plays launched into which campaign ' +
      'for how many people. Plays launch automatically on the first sweep of each month.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/planner'),
  },
  {
    name: 'get_planner_year',
    title: 'The whole 12-month plan',
    description:
      'Every month of the outreach planner with its buying mode, what buyers are doing, the ' +
      'benchmark, and each play’s segment and touches.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/planner/year'),
  },
  {
    name: 'run_planner',
    title: 'Launch this month’s plays now',
    readOnly: false,
    description:
      'Runs this month’s plays now instead of waiting for the next hourly sweep. Idempotent: ' +
      'a play already launched this month for a product is not launched again.',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.post('/planner/run', {}),
  },
  {
    name: 'set_planner',
    title: 'Turn the planner on or off for a product',
    readOnly: false,
    description: 'The planner is on by default for every product.',
    inputSchema: {
      type: 'object',
      properties: { offeringId: { type: 'string' }, enabled: { type: 'boolean' } },
      required: ['offeringId', 'enabled'],
    },
    run: (client, args) =>
      client.put(`/planner/offerings/${seg(args, 'offeringId')}`, {
        enabled: args.enabled === true,
      }),
  },
  {
    name: 'get_ab_results',
    title: 'A/B test results for a plan',
    description:
      'Sent and replied per arm (A = the step intent, B-D = variants) and every decided test. ' +
      'Tests decide themselves: at 50+ sends per arm a leader ahead at 95% confidence wins, and ' +
      'at 200+ per arm the best wins (a tie keeps A). The winner becomes the step intent.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { cadenceId: { type: 'string' } },
      required: ['cadenceId'],
    },
    run: (client, args) => client.get(`/cadences/${seg(args, 'cadenceId')}/variants`),
  },
  {
    name: 'create_cadence',
    title: 'Write a plan',
    description:
      'Create a plan of touches, as a draft unless status is "active". Each step names a ' +
      'network, an action and a delay in hours after the previous step, and may carry a ' +
      'condition evaluated when it falls due; a step whose condition is false is skipped on ' +
      'the record. Two neighbouring steps with opposite conditions are a branch, e.g. ' +
      'linkedin connect (waitForAcceptanceHours 168), then linkedin send_dm if_connected, ' +
      'then email send_email if_not_connected. Writing a plan decides nothing about what is ' +
      'automated: every step still goes through the policy engine when it falls due.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        campaignId: { type: 'string' },
        status: { type: 'string', enum: ['draft', 'active'] },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              network: { type: 'string' },
              action: { type: 'string' },
              delayHours: { type: 'number' },
              intent: { type: 'string' },
              stopOnReply: { type: 'boolean' },
              condition: {
                type: 'string',
                enum: [
                  'always',
                  'if_connected',
                  'if_not_connected',
                  'if_no_reply',
                  'if_clicked',
                  'if_not_clicked',
                ],
              },
              waitForAcceptanceHours: {
                type: 'number',
                description: 'On a linkedin connect step only.',
              },
            },
            required: ['network', 'action'],
          },
        },
      },
      required: ['name', 'steps'],
    },
    // Validation is the server's: a malformed plan comes back as sentences.
    run: (client, args) =>
      client.post('/cadences', {
        name: require(args, 'name'),
        steps: Array.isArray(args.steps) ? args.steps : [],
        ...(str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {}),
        ...(str(args, 'status') ? { status: str(args, 'status') } : {}),
      }),
  },
  {
    name: 'research_grid',
    title: 'Ask questions across many prospects',
    description:
      'Create a grid: N questions answered for M prospects, from stored evidence only. ' +
      'Cells with no supporting evidence come back empty rather than guessed. Costs one ' +
      'model call per cell, so the grid reports its size before you run it.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        questions: { type: 'array', items: { type: 'string' } },
        personIds: { type: 'array', items: { type: 'string' } },
        campaignId: { type: 'string' },
      },
      required: ['name', 'questions', 'personIds'],
    },
    run: (client, args) =>
      client.post('/grids', {
        name: require(args, 'name'),
        questions: Array.isArray(args.questions) ? args.questions : [],
        personIds: Array.isArray(args.personIds) ? args.personIds : [],
        ...(str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {}),
      }),
  },
  {
    name: 'run_grid',
    title: 'Answer outstanding grid cells',
    description: 'Advance a grid and report how far it got. Safe to call repeatedly; it resumes.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        gridId: { type: 'string' },
        limit: { type: 'number', description: 'Cells to answer in this call.' },
      },
      required: ['gridId'],
    },
    run: (client, args) =>
      client.post(`/grids/${seg(args, 'gridId')}/run`, {
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      }),
  },
  {
    name: 'read_grid',
    title: 'Read a grid',
    description: 'The grid as a table, with each answer and the evidence it rests on.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { gridId: { type: 'string' } },
      required: ['gridId'],
    },
    run: (client, args) => client.get(`/grids/${seg(args, 'gridId')}`),
  },
  {
    name: 'list_playbooks',
    title: 'List playbooks',
    description:
      'Prepackaged plays: who to look for, what should trigger a touch, and the sequence ' +
      'of touches. A good starting point when a campaign has no brief yet.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/playbooks'),
  },
  {
    name: 'add_prospect',
    title: 'Add a prospect',
    description:
      'Start the pipeline from a URL — a profile, a company page, a post. Enrichment, ' +
      'identity resolution, signals and scoring run from there.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        campaignId: { type: 'string' },
      },
      required: ['url'],
    },
    run: (client, args) =>
      client.post('/prospects/by-url', {
        url: require(args, 'url'),
        ...(str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {}),
      }),
  },
  {
    name: 'start_product_campaigns',
    title: 'Start a campaign for each of your sites',
    description:
      'For a workspace that sells several products: give it your own sites (not prospects). ' +
      'Each is read, saved as a product with its own voice and buyer profile, and given a ' +
      'campaign that starts searching for buyers. Sites already a product are skipped. ' +
      'Returns a batchId; watch it with batch_status.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        domains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Your sites, e.g. ["ugig.net", "nichedb.dev"]. Up to 100.',
        },
        autopilot: {
          type: 'boolean',
          description: 'Send without per-message approval. Default false.',
        },
      },
      required: ['domains'],
    },
    run: (client, args) => {
      const domains = Array.isArray(args.domains)
        ? args.domains.filter((d): d is string => typeof d === 'string' && d.trim() !== '')
        : [];
      if (domains.length === 0) throw new Error('domains is required');
      return client.post('/campaigns/bulk', { domains, autopilot: args.autopilot === true });
    },
  },
  {
    name: 'batch_status',
    title: 'Progress of a bulk submission',
    description: 'Each item in a batch with its state (pending, running, done, failed) and error.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { batchId: { type: 'string' } },
      required: ['batchId'],
    },
    run: (client, args) => client.get(`/batches/${seg(args, 'batchId')}`),
  },
  {
    name: 'add_people_from_social',
    title: 'Hand over people from a social network',
    description:
      'Add people known only by a social handle (Bluesky, Mastodon, X, GitHub, ...): the accounts ' +
      'you follow, or their followers. Each lands in a campaign for assessment; their bio becomes a ' +
      'signal and an OpenProfile.md is assembled from their profile and home page. Nothing is sent.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        people: {
          type: 'array',
          maxItems: 200,
          items: {
            type: 'object',
            properties: {
              network: {
                type: 'string',
                description:
                  'bluesky, mastodon, x, github, reddit, youtube, instagram, linkedin, nostr',
              },
              handle: {
                type: 'string',
                description: 'Without the @. A Fediverse handle keeps its host: ada@hachyderm.io.',
              },
              profileUrl: { type: 'string' },
              platformUserId: {
                type: 'string',
                description: 'A DID or numeric id, when the network has one.',
              },
              displayName: { type: 'string' },
              bio: { type: 'string' },
              avatarUrl: { type: 'string' },
              via: {
                type: 'string',
                description: 'How you came by them: follow, following, followers, graph.',
              },
            },
            required: ['network', 'handle'],
          },
        },
        campaignId: { type: 'string', description: "Defaults to the workspace's active campaign." },
        source: {
          type: 'string',
          description: 'The client sending them, recorded on the audit trail.',
        },
      },
      required: ['people'],
    },
    run: (client, args) =>
      client.post('/people/from-social', {
        people: Array.isArray(args.people) ? args.people : [],
        source: str(args, 'source') ?? 'mcp',
        ...(str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {}),
      }),
  },
  {
    name: 'list_buyer_leads',
    title: 'List buyer leads found in public communities',
    description:
      'Posts on Reddit, Hacker News and Bluesky from people who look ready to buy what a monitored brand ' +
      'sells, newest first: source, community, a quoted excerpt, the link, an intent score (0-100) with ' +
      'the reason, and any drafted reply. Also returns the monitors. Replies are never posted for you.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['new', 'replied', 'dismissed'] },
        monitorId: { type: 'string' },
        minIntent: { type: 'number', minimum: 0, maximum: 100 },
      },
    },
    run: (client, args) => {
      const params = new URLSearchParams();
      if (str(args, 'status')) params.set('status', str(args, 'status') as string);
      if (str(args, 'monitorId')) params.set('monitor', str(args, 'monitorId') as string);
      if (typeof args.minIntent === 'number') params.set('minIntent', String(args.minIntent));
      return client.get(`/buyer-leads${params.size ? `?${params}` : ''}`);
    },
  },
  {
    name: 'create_buyer_lead_monitor',
    title: 'Watch public communities for buyers of a brand',
    description:
      'Creates a monitor that searches Reddit (named subreddits), Hacker News, Bluesky, W3BS Social (social.w3bs.org) and the web (Google: all of ' +
      'Reddit and the forums, once a day) for a brand on a ' +
      'schedule (default every 6 hours, never more than hourly) and scores each post for buyer intent. A ' +
      'name or a product id is enough: keywords and subreddits are suggested when left out. New leads over ' +
      'minIntent go into a daily digest email.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        url: { type: 'string' },
        description: { type: 'string' },
        offeringId: { type: 'string', description: 'A product id from the workspace' },
        keywords: { type: 'array', items: { type: 'string' } },
        subreddits: { type: 'array', items: { type: 'string' } },
        exclude: { type: 'array', items: { type: 'string' } },
        sources: {
          type: 'array',
          items: { type: 'string', enum: ['reddit', 'hackernews', 'bluesky', 'w3bs', 'web'] },
        },
        minIntent: { type: 'number', minimum: 0, maximum: 100 },
        everyMinutes: { type: 'number', minimum: 60 },
      },
    },
    run: (client, args) => client.post('/buyer-leads/monitors', args),
  },
  {
    name: 'update_buyer_lead_monitor',
    title: 'Change a buyer-lead monitor',
    description:
      'Changes keywords, subreddits, sources, the intent floor, the schedule, or pauses a monitor (enabled: false).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        keywords: { type: 'array', items: { type: 'string' } },
        painPhrases: {
          type: 'array',
          items: { type: 'string' },
          description:
            'The words people use when the problem hits them ("can\'t find communities"), not the category. Searched first; matches rank above keyword matches. Replaces the list.',
        },
        subreddits: { type: 'array', items: { type: 'string' } },
        exclude: { type: 'array', items: { type: 'string' } },
        sources: { type: 'array', items: { type: 'string' } },
        minIntent: { type: 'number' },
        everyMinutes: { type: 'number' },
        enabled: { type: 'boolean' },
        digest: { type: 'boolean' },
        instantEmail: {
          type: 'boolean',
          description: 'Email new leads as soon as a scan finds them (on for new monitors).',
        },
      },
      required: ['id'],
    },
    run: (client, args) => {
      const { id, ...rest } = args;
      return client.patch!(`/buyer-leads/monitors/${encodeURIComponent(String(id))}`, rest);
    },
  },
  {
    name: 'generate_buyer_lead_pain_phrases',
    title: 'Draft pain phrases for a monitor',
    description:
      "Asks the model for the complaint phrases a monitor's buyers write when the problem hits them, and merges " +
      'them into the ones it has (nothing is removed). Edit them with update_buyer_lead_monitor painPhrases.',
    readOnly: false,
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: (client, args) => client.post(`/buyer-leads/monitors/${seg(args, 'id')}/phrases`, {}),
  },
  {
    name: 'campaign_hubs',
    title: "A campaign's hubs",
    description:
      "The accounts a campaign's leads follow and reply to on Bluesky and Mastodon, ranked (score = leads " +
      "following + 2 x leads replying, at least two leads behind each), plus the leads' own X and LinkedIn " +
      "handles to watch by hand. refresh: true re-reads the leads' public graphs first (about a second per " +
      'lead). Nothing is followed or posted.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string' },
        refresh: { type: 'boolean', description: 'Recompute the ranking now.' },
        limit: { type: 'number', description: 'Hubs to return (default all, ranking keeps 25).' },
      },
      required: ['campaignId'],
    },
    run: (client, args) => {
      const path = `/campaigns/${seg(args, 'campaignId')}/hubs${
        typeof args.limit === 'number' ? `?limit=${args.limit}` : ''
      }`;
      return args.refresh === true ? client.post(path, {}) : client.get(path);
    },
  },
  {
    name: 'scan_buyer_lead_monitor',
    title: 'Scan a buyer-lead monitor now',
    description:
      'Runs a monitor immediately instead of waiting for its schedule. Takes up to a minute or two: the ' +
      'Reddit archive is read politely, a few seconds per request.',
    readOnly: false,
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: (client, args) => client.post(`/buyer-leads/monitors/${seg(args, 'id')}/scan`, {}),
  },
  {
    name: 'draft_buyer_lead_reply',
    title: 'Draft a reply to a buyer lead',
    description:
      'Writes a helpful, disclosed reply to one lead and stores it on the lead. It is NOT posted: give it ' +
      'to the human, who posts it in the community under their own name, then mark the lead replied.',
    readOnly: false,
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: (client, args) => client.post(`/buyer-leads/${seg(args, 'id')}/draft`, {}),
  },
  {
    name: 'preview_buyer_conversations',
    title: 'See who is asking for what a website sells',
    description:
      'Reads a website, searches the last two weeks of Reddit, Hacker News and Bluesky for people asking ' +
      'for what it sells, and returns up to 12 posts scored for fit (0-100) with a reason. Stores nothing ' +
      'and needs no monitor; cached a day per site. Use create_buyer_lead_monitor to keep watching.',
    readOnly: false,
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    run: async (client, args) => {
      type Body = { preview?: unknown; status?: string; id?: string };
      let body = (await client.post('/public/buyers/preview?wait=60', {
        url: require(args, 'url'),
      })) as Body;
      // A slow preview is a job (c0mpute can take minutes under load): poll it.
      const deadline = Date.now() + 4 * 60_000;
      while (!body.preview && body.status === 'running' && body.id && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        body = (await client.get(`/public/buyers/preview/${encodeURIComponent(body.id)}`)) as Body;
      }
      return body;
    },
  },
  {
    name: 'buyer_reply_attribution',
    title: 'Trace buyer-lead replies to visits, signups and sales',
    description:
      'Last 30 days: replies marked sent, and the visits, signups, purchases and revenue the pixel traced ' +
      'back to their tagged links (og_ref=og.<lead id>), plus the pixel snippet to install on the site.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/buyer-leads/attribution'),
  },
  {
    name: 'set_product_demo',
    title: 'Set a product demo video',
    description:
      'Sets (or clears, with demoUrl null) the https link to a short demo video for one product. ' +
      'First-touch emails carry it verbatim under the body, once per person, and buyer-lead replies ' +
      'may cite it — showing the product beats describing it in a cold message.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        offeringId: { type: 'string', description: 'The product id from GET /products.' },
        demoUrl: { type: ['string', 'null'] },
      },
      required: ['offeringId', 'demoUrl'],
    },
    run: (client, args) =>
      client.put(`/products/${seg(args, 'offeringId')}/demo`, {
        demoUrl: args.demoUrl ?? null,
      }),
  },
  {
    name: 'get_product_brain',
    title: 'Get a product brain as markdown files',
    description:
      'A product as the shared "brain repo" markdown files a marketing team keeps in git: ' +
      'knowledge/positioning.md (what it is, who for, why different), voice.md (brand voice, ' +
      'samples, claims never to make), audience.md (ICP from its campaigns) and objections.md ' +
      '(what prospects pushed back on or asked, redacted). Returns {files: {path: markdown}}. ' +
      'Pass slug to nest the paths under knowledge/<slug>/ for a multi-product brain.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        offeringId: { type: 'string', description: 'The product id from GET /products.' },
        slug: { type: 'string', description: 'Optional directory name under knowledge/.' },
      },
      required: ['offeringId'],
    },
    run: (client, args) =>
      client.get(`/products/${seg(args, 'offeringId')}/brain`, {
        slug: str(args, 'slug'),
      }),
  },
  {
    name: 'set_product_brain',
    title: 'Write edited brain files back to a product',
    description:
      'Imports edited brain markdown: knowledge/positioning.md updates the product (name, ' +
      'category, url, description, value propositions, problems it solves, competitors) and ' +
      'knowledge/voice.md updates its voice (style, instructions, max_words, samples, never ' +
      'claim). Audience and objections are export-only. Fields absent from the files are kept. ' +
      'Returns which fields changed.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        offeringId: { type: 'string', description: 'The product id from GET /products.' },
        files: {
          type: 'object',
          description: 'Path to markdown, e.g. {"knowledge/voice.md": "---\\nstyle: ..."}.',
          additionalProperties: { type: 'string' },
        },
        slug: { type: 'string', description: 'Read the files under knowledge/<slug>/.' },
      },
      required: ['offeringId', 'files'],
    },
    run: (client, args) =>
      client.put(`/products/${seg(args, 'offeringId')}/brain`, {
        files: args.files && typeof args.files === 'object' ? args.files : {},
        ...(str(args, 'slug') ? { slug: str(args, 'slug') } : {}),
      }),
  },
  {
    name: 'update_buyer_lead',
    title: 'Mark a buyer lead replied or dismissed',
    description:
      'Sets a lead to replied, dismissed or back to new, or saves an edited reply draft.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['new', 'replied', 'dismissed'] },
        replyDraft: { type: 'string' },
      },
      required: ['id'],
    },
    run: (client, args) =>
      client.patch!(`/buyer-leads/${seg(args, 'id')}`, {
        ...(str(args, 'status') ? { status: str(args, 'status') } : {}),
        ...(typeof args.replyDraft === 'string' ? { replyDraft: args.replyDraft } : {}),
      }),
  },
  {
    name: 'lead_sources_status',
    title: 'See the lead base and its import sources',
    description:
      'How many companies, people and people with an email the deployment holds, and per import source ' +
      '(Wikidata businesses, the Majestic Million, nichedb.dev SaaS/extensions/MCP/deal stores/podcasts): ' +
      'rows stored, today against its daily cap, last and next run, last error.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/lead-sources'),
  },
  {
    name: 'pick_imported_leads',
    title: 'Queue imported companies into a campaign',
    description:
      'Picks imported companies the campaign has not read yet, filtered by source, industry (substring), ' +
      'ISO country and SEO score, and queues a site crawl for each so the pipeline can find the people. ' +
      'Default order is weakest SEO first (reachable homepages scoring under 70, most issues first, then ' +
      'not-yet-audited); sort "rank" uses the importer rank. Unreachable sites are never picked. Each ' +
      'crawl is one site read, so keep limit modest (default 25, max 200).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string' },
        sources: { type: 'array', items: { type: 'string' } },
        industry: { type: 'string' },
        country: { type: 'string', description: 'ISO 3166 alpha-2, e.g. DE' },
        maxScore: { type: 'number', description: 'Only audited homepages scoring at most this.' },
        sort: { type: 'string', enum: ['weak_seo', 'rank'] },
        limit: { type: 'number' },
      },
      required: ['campaignId'],
    },
    run: (client, args) =>
      client.post(`/campaigns/${seg(args, 'campaignId')}/discover/leads`, {
        ...(Array.isArray(args.sources) ? { sources: args.sources } : {}),
        ...(str(args, 'industry') ? { industry: str(args, 'industry') } : {}),
        ...(str(args, 'country') ? { country: str(args, 'country') } : {}),
        ...(typeof args.maxScore === 'number' ? { maxScore: args.maxScore } : {}),
        ...(str(args, 'sort') ? { sort: str(args, 'sort') } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      }),
  },
  {
    name: 'preview_imported_leads',
    title: 'Preview imported companies by SEO score',
    description:
      'What pick_imported_leads would choose, without queuing anything: imported companies with no ' +
      'people yet, each with its homepage SEO score, grade and issue count. Weakest SEO first by ' +
      'default; filter with maxScore, sources, industry, country.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        sources: { type: 'array', items: { type: 'string' } },
        industry: { type: 'string' },
        country: { type: 'string' },
        maxScore: { type: 'number' },
        sort: { type: 'string', enum: ['weak_seo', 'rank'] },
        limit: { type: 'number' },
      },
    },
    run: (client, args) =>
      client.get('/lead-sources/candidates', {
        ...(Array.isArray(args.sources) ? { sources: args.sources.map(String).join(',') } : {}),
        ...(str(args, 'industry') ? { industry: str(args, 'industry')! } : {}),
        ...(str(args, 'country') ? { country: str(args, 'country')! } : {}),
        ...(typeof args.maxScore === 'number' ? { maxScore: String(args.maxScore) } : {}),
        ...(str(args, 'sort') ? { sort: str(args, 'sort')! } : {}),
        limit: String(typeof args.limit === 'number' ? Math.min(args.limit, 200) : 25),
      }),
  },
  {
    name: 'list_ideas',
    title: 'List product ideas people keep asking for',
    description:
      'Ideas found on Reddit: posts of people asking for a site, app or tool, grouped by what they want ' +
      'and ranked by how many different people asked. Status "build" means enough people asked; ' +
      '"building" means it was handed to chovy.com.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['watching', 'build', 'building', 'dismissed'] },
      },
    },
    run: (client, args) =>
      client.get(
        str(args, 'status')
          ? `/ideas?status=${encodeURIComponent(str(args, 'status') as string)}`
          : '/ideas',
      ),
  },
  {
    name: 'get_idea',
    title: 'Read one idea and the posts that asked for it',
    description:
      'One idea: what people want it to do, its worth score and verdict (build / validate / watch / ' +
      'crowded), revenue its sources quote, matching launches (rivals), and every post that asked, with links.',
    readOnly: true,
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: (client, args) => client.get(`/ideas/${seg(args, 'id')}`),
  },
  {
    name: 'scan_ideas',
    title: 'Scan Reddit and idea feeds for things worth building',
    description:
      "Reads the workspace's subreddits and RSS Amplifier feeds (Ask HN, founder case studies, " +
      'essays, Show HN launches) now, or only the ones given. Keeps asks and signals (pains, products ' +
      'making money), files them under ideas, and counts matching launches as rivals. Takes up to a ' +
      'minute: the public Reddit archive is read slowly on purpose.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        subs: { type: 'array', items: { type: 'string' } },
        feeds: {
          type: 'array',
          items: { type: 'string' },
          description: 'RSS Amplifier feed slugs, e.g. hnrss-org-7 (Ask HN)',
        },
      },
    },
    run: (client, args) =>
      client.post('/ideas/scan', {
        ...(Array.isArray(args.subs) ? { subs: args.subs } : {}),
        ...(Array.isArray(args.feeds) ? { feeds: args.feeds } : {}),
      }),
  },
  {
    name: 'set_idea_feeds',
    title: 'Choose the feeds the idea generator reads',
    description:
      'Replaces the RSS Amplifier feeds scanned for ideas. Each is a slug (or rssamplifier.com URL) ' +
      'with a role: "asks" (people asking for tools, like Ask HN), "signals" (case studies and essays ' +
      'about what sells; the default for a new slug), or "built" (launches, counted as competition).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        feeds: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              slug: { type: 'string' },
              role: { type: 'string', enum: ['asks', 'signals', 'built'] },
              name: { type: 'string' },
            },
            required: ['slug'],
          },
        },
      },
      required: ['feeds'],
    },
    run: (client, args) => client.put('/ideas/settings', { feeds: args.feeds }),
  },
  {
    name: 'build_idea',
    title: 'Build an idea with chovy.com',
    description:
      'Hands the idea (what to build, what it must do, who asked) to chovy.com and returns the link that ' +
      'opens its build intake with the idea filled in. Marks the idea "building".',
    readOnly: false,
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: (client, args) => client.post(`/ideas/${seg(args, 'id')}/build`, {}),
  },
  {
    name: 'list_audience_watches',
    title: 'List the accounts whose audience is being read',
    description:
      "The workspace's own accounts that are watched for engagement, and what each one reads. A " +
      'watch that stopped carries the reason it stopped.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { campaignId: { type: 'string' } },
    },
    run: (client, args) =>
      client.get(
        str(args, 'campaignId')
          ? `/audience?campaignId=${encodeURIComponent(str(args, 'campaignId') as string)}`
          : '/audience',
      ),
  },
  {
    name: 'watch_audience',
    title: 'Watch an account of your own for engagement',
    description:
      'Turn the people who follow, like, repost, reply to or mention one of your own accounts into ' +
      'prospects in a campaign. Bluesky is read from the public API; X needs a connected account on ' +
      'a plan that permits the reads; LinkedIn is hand-off only. Nothing is sent: each engager lands ' +
      'as a person with the engagement as evidence, and an automation rule is what may enrol them.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        network: { type: 'string', description: 'bluesky, x or linkedin' },
        account: {
          type: 'string',
          description: 'Your handle on that network, or your profile URL. Not the prospect.',
        },
        campaignId: { type: 'string', description: "Defaults to the workspace's active campaign." },
        kinds: {
          type: 'array',
          items: { type: 'string' },
          description: 'follow, like, repost, reply, mention. All of them when omitted.',
        },
        pollMinutes: { type: 'number', description: 'How often to read. 5 at the fastest.' },
        enabled: { type: 'boolean' },
      },
      required: ['network', 'account'],
    },
    run: (client, args) =>
      client.post('/audience', {
        network: require(args, 'network'),
        account: require(args, 'account'),
        ...(str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {}),
        ...(Array.isArray(args.kinds) ? { kinds: args.kinds } : {}),
        ...(typeof args.pollMinutes === 'number' ? { pollMinutes: args.pollMinutes } : {}),
        ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
      }),
  },
  {
    name: 'list_job_posts',
    title: 'List saved job postings and the people found behind them',
    description:
      'Job postings the workspace is working from, newest first, each with its company, whether a ' +
      'recruiting agency placed it, and the people a search found: name, role, LinkedIn profile, ' +
      'any address the company published, and the search result as evidence.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          description: 'new, contact_found, no_contact, failed, contacted, applied or archived',
        },
      },
    },
    run: (client, args) =>
      client.get(
        str(args, 'status')
          ? `/job-posts?status=${encodeURIComponent(str(args, 'status') as string)}`
          : '/job-posts',
      ),
  },
  {
    name: 'search_job_posts',
    title: 'Search the job boards by keyword',
    description:
      'Search Workable, Greenhouse, Lever and Ashby for postings matching a keyword such as ' +
      '"senior software engineer (remote)" (the quoted part is the title, parentheses are loose ' +
      'qualifiers), and add them to the list. Each is then read and searched for its people.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string' },
        boards: { type: 'array', items: { type: 'string' }, description: 'All four when omitted.' },
        limit: { type: 'number', description: 'Postings to add, 20 by default, 50 at most.' },
        campaignId: {
          type: 'string',
          description: 'Promote the best contact of each posting into this campaign.',
        },
      },
      required: ['keyword'],
    },
    run: (client, args) =>
      client.post('/job-posts/search', {
        keyword: require(args, 'keyword'),
        ...(Array.isArray(args.boards) ? { boards: args.boards } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        ...(str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {}),
      }),
  },
  {
    name: 'add_job_posts',
    title: 'Add job postings by URL',
    description:
      'Save one or more job posting URLs (Workable, Greenhouse, Lever, Ashby, or any careers page). ' +
      'A URL already in the list is reported as a duplicate.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        urls: { type: 'array', items: { type: 'string' } },
        campaignId: { type: 'string' },
      },
      required: ['urls'],
    },
    run: (client, args) =>
      client.post('/job-posts', {
        urls: Array.isArray(args.urls) ? args.urls : [],
        ...(str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {}),
      }),
  },
  {
    name: 'find_job_post_contacts',
    title: 'Find the people behind one job posting, now',
    description:
      'Read the posting from its board and search LinkedIn for the founders, engineering leaders ' +
      'and recruiters of the company. Only results that name the company as itself are kept.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { jobPostId: { type: 'string' } },
      required: ['jobPostId'],
    },
    run: (client, args) => client.post(`/job-posts/${seg(args, 'jobPostId')}/resolve`, {}),
  },
  {
    name: 'promote_job_post_contact',
    title: 'Put a job-post contact into a campaign',
    description:
      'Add one person found behind a posting to a campaign, with their employer and any address ' +
      'their company published. Nothing is sent: they become a prospect awaiting approval.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        jobPostId: { type: 'string' },
        contactId: { type: 'string' },
        campaignId: { type: 'string', description: "Defaults to the posting's own campaign." },
      },
      required: ['jobPostId', 'contactId'],
    },
    run: (client, args) =>
      client.post(
        `/job-posts/${seg(args, 'jobPostId')}/contacts/${seg(args, 'contactId')}/promote`,
        str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {},
      ),
  },
  {
    name: 'update_job_post',
    title: 'Edit or remove a job posting',
    description:
      "Set a posting's status (contacted, applied, archived, …), its notes, or its campaign; or " +
      'remove it with remove: true.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        jobPostId: { type: 'string' },
        status: { type: 'string' },
        notes: { type: 'string' },
        campaignId: { type: 'string' },
        remove: { type: 'boolean' },
      },
      required: ['jobPostId'],
    },
    run: async (client, args) => {
      const path = `/job-posts/${seg(args, 'jobPostId')}`;
      if (args.remove === true) {
        if (!client.delete) throw new Error('this client cannot delete');
        return client.delete(path);
      }
      if (!client.patch) throw new Error('this client cannot edit');
      return client.patch(path, {
        ...(str(args, 'status') ? { status: str(args, 'status') } : {}),
        ...(typeof args.notes === 'string' ? { notes: args.notes } : {}),
        ...(str(args, 'campaignId') ? { campaignId: str(args, 'campaignId') } : {}),
      });
    },
  },
  {
    name: 'get_openprofile',
    title: "Get a person's OpenProfile.md",
    description:
      'The OpenProfile.md (logicsrc.com/openprofile) assembled for one person: name, handle, Emoji and ' +
      'Pronouns when they stated them (never inferred), home ' +
      'page, the accounts that are theirs, topics. Absent until the openprofile job has run for them.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { personId: { type: 'string' } },
      required: ['personId'],
    },
    run: async (client, args) => {
      const result = (await client.get(`/people/${seg(args, 'personId')}/openprofile.md`)) as {
        raw?: string;
      };
      return { markdown: result.raw ?? '' };
    },
  },
  {
    name: 'update_openprofile',
    title: "Correct a person's OpenProfile.md",
    description:
      'Correct the OpenProfile.md OutreachGraph assembled for a person. Send the whole edited file ' +
      'as `markdown`, or a partial overlay: `identity` keys (null removes one), `headline`, and ' +
      '`sections` by name (`accounts`, `topics`, `broadcast`, `guest`, ...; the single word `none` ' +
      'removes a generated section). What you write wins over what the generator wrote; the rest ' +
      'is still generated. `public` switches the profile public or private; `handle` names it.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        personId: { type: 'string' },
        markdown: {
          type: 'string',
          description: 'The whole OpenProfile.md, when editing the file.',
        },
        identity: {
          type: 'object',
          additionalProperties: { type: ['string', 'null'] },
          description: 'Identity block keys: Kind, Handle, Web, Avatar, Location, Pronouns, ...',
        },
        headline: { type: ['string', 'null'] },
        sections: {
          type: 'object',
          additionalProperties: { type: ['string', 'null'] },
          description: 'Section bodies in Markdown, by normalised section name.',
        },
        public: { type: 'boolean' },
        handle: { type: ['string', 'null'] },
      },
      required: ['personId'],
    },
    run: (client, args) => {
      const personId = require(args, 'personId');
      const body: Record<string, unknown> = {};
      for (const key of [
        'markdown',
        'identity',
        'headline',
        'sections',
        'public',
        'handle',
      ] as const) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      // An empty overlay is the server's to refuse, so that every mutation
      // still leaves this process as an HTTP call.
      return client.put(`/people/${encodeURIComponent(personId)}/openprofile`, body);
    },
  },
  {
    name: 'publish_openprofile',
    title: "Switch a person's OpenProfile.md public or private",
    description:
      'Make the OpenProfile.md OutreachGraph holds about a person public, so directories such as ' +
      'nichedb.dev can read it at /api/v1/people/{id}/openprofile.md and through /api/v1/openprofiles, ' +
      'or private again. A public profile never carries an email or phone. A suppressed person is never public.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        personId: { type: 'string' },
        public: { type: 'boolean' },
      },
      required: ['personId', 'public'],
    },
    run: (client, args) =>
      client.post(`/people/${seg(args, 'personId')}/openprofile/publish`, {
        public: args.public === true,
      }),
  },
  {
    name: 'list_senders',
    title: 'List sending accounts',
    description:
      'List every mailbox, LinkedIn session and X account this workspace sends from, with ' +
      "each one's status, daily cap, today's cap after warm-up, how many it has sent today " +
      'and its warm-up day. Use it to explain why a send was deferred to tomorrow: when every ' +
      'account on a network is at its cap, approved messages wait rather than fail.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        network: {
          type: 'string',
          enum: ['email', 'linkedin', 'x'],
          description: 'Only the accounts on this network.',
        },
      },
    },
    run: async (client, args) => {
      const result = (await client.get('/senders')) as { senders?: { network?: string }[] };
      const network = str(args, 'network');
      if (!network) return result;
      return { senders: (result.senders ?? []).filter((sender) => sender.network === network) };
    },
  },
  {
    name: 'list_mailboxes',
    title: 'List mailboxes',
    description:
      'List the email addresses this workspace sends cold email from, each with a 0-100 ' +
      'health score and the issues lowering it, bounce risk (low/medium/high over 30 days), ' +
      "today's sends against its cap, warm-up progress, and whether its replies are being " +
      'read over IMAP (and the last error if not). Use it before blaming copy for a lack of ' +
      'replies: a mailbox whose inbox cannot be read never shows one.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/mailboxes'),
  },
  {
    name: 'check_mailbox_dns',
    title: 'Check a mailbox domain',
    description:
      'Check SPF, DKIM, DMARC and MX for the domain one mailbox sends from, with what to add ' +
      'when a record is missing. Cold email from a domain without SPF and DMARC lands in spam.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { mailboxId: { type: 'string', description: 'The id from list_mailboxes.' } },
      required: ['mailboxId'],
    },
    run: (client, args) => client.get(`/mailboxes/${seg(args, 'mailboxId')}/dns`),
  },
  {
    name: 'suppress',
    title: 'Never contact this person again',
    description:
      'Record an opt-out. This survives deletion of the person, so a later provider lookup ' +
      'cannot silently re-ingest them. Use it whenever somebody asks not to be contacted.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        personId: { type: 'string' },
        reason: {
          type: 'string',
          enum: ['do_not_contact', 'consumer_opt_out', 'customer_request', 'complaint'],
          description: 'consumer_opt_out when they asked themselves. Default do_not_contact.',
        },
      },
      required: ['personId'],
    },
    run: (client, args) =>
      client.post('/suppressions', {
        matchKeys: [`person:${require(args, 'personId')}`],
        reason: str(args, 'reason') ?? 'do_not_contact',
      }),
  },
  {
    name: 'add_leads_to_campaign',
    title: 'Add leads to an existing campaign',
    description:
      'Append up to 5,000 leads to a campaign that is already running, as `leads` (email, ' +
      'first_name, last_name, company_domain, job_title, linkedin_url...) or as the text of a ' +
      'CSV file. People already in the campaign or its project, and anyone on a suppress list, ' +
      'are skipped. Screening flags generated names, relay and temp-mail addresses, bot and test ' +
      'accounts and role inboxes, and holds them back from sending unless allowFlagged. The ' +
      'result is a per-row report: every rejected, skipped and flagged row with the reason. ' +
      'Report those to the user rather than summarising them away.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string' },
        leads: { type: 'array', items: { type: 'object' } },
        csv: { type: 'string', description: 'A CSV with a header row. Send this or leads.' },
        consentSource: { type: 'string', description: 'Where these people came from.' },
        allowFlagged: { type: 'boolean', description: 'Send to screened leads too.' },
      },
      required: ['campaignId'],
    },
    run: (client, args) =>
      client.post(`/autogtm/campaigns/${seg(args, 'campaignId')}/leads`, {
        ...(Array.isArray(args.leads) ? { leads: args.leads } : {}),
        // Untrimmed: the file's own line endings are part of the CSV.
        ...(typeof args.csv === 'string' && args.csv.trim() ? { csv: args.csv } : {}),
        ...(str(args, 'consentSource') ? { consent_source: str(args, 'consentSource') } : {}),
        allow_flagged: args.allowFlagged === true,
      }),
  },
  {
    name: 'get_import_report',
    title: 'Read an import report',
    description:
      'Every row an import rejected, skipped or flagged, with the column or check behind it, ' +
      'for the task_id an import or add_leads_to_campaign returned.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
    run: (client, args) => client.get(`/autogtm/campaigns/import/${seg(args, 'taskId')}/report`),
  },
  {
    name: 'list_screened_leads',
    title: 'List leads held back by screening',
    description:
      'A campaign’s leads that lead screening is holding back from sending, each with its ' +
      'reasons (generated name, relay address, temp-mail domain, bot or test account, role ' +
      'inbox). Nothing is sent to them until a human allows them.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string' },
        includeAllowed: { type: 'boolean' },
      },
      required: ['campaignId'],
    },
    run: (client, args) =>
      client.get(
        `/autogtm/campaigns/${seg(args, 'campaignId')}/screened`,
        args.includeAllowed === true ? { include_allowed: 'true' } : {},
      ),
  },
  {
    name: 'allow_screened_lead',
    title: 'Send to a screened lead anyway',
    description:
      'Clears (allow: true) or restores (allow: false) the screening hold on one lead. Only do ' +
      'this when the user has looked at the reason and decided the person is real.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { personId: { type: 'string' }, allow: { type: 'boolean' } },
      required: ['personId', 'allow'],
    },
    run: (client, args) =>
      client.post(`/autogtm/leads/${seg(args, 'personId')}/screening`, {
        allow: args.allow === true,
      }),
  },
  {
    name: 'enrich_campaign_leads',
    title: 'Fill in leads’ missing name, title and LinkedIn',
    description:
      'Starts a background run over a campaign’s leads: names from unambiguous addresses ' +
      '(first.last@, free), then People Data Labs when configured, then a Google search of ' +
      'LinkedIn taken only when the result carries the full name and the company. Fills blanks ' +
      'only, caches every search, and is capped per run and per day. Returns the status; call ' +
      'get_lead_enrichment later for the outcome.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string' },
        maxSearches: { type: 'number', description: 'New searches this run may spend.' },
      },
      required: ['campaignId'],
    },
    run: async (client, args) => {
      const base = `/autogtm/campaigns/${seg(args, 'campaignId')}`;
      await client.post(
        `${base}/enrich`,
        typeof args.maxSearches === 'number' ? { max_searches: args.maxSearches } : {},
      );
      return client.get(`${base}/enrichment`);
    },
  },
  {
    name: 'get_lead_enrichment',
    title: 'What a campaign’s leads are missing',
    description:
      'How many of a campaign’s leads lack a name, job title or LinkedIn, which enrichment ' +
      'providers are configured, searches spent today against the cap, and the last run.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { campaignId: { type: 'string' } },
      required: ['campaignId'],
    },
    run: (client, args) => client.get(`/autogtm/campaigns/${seg(args, 'campaignId')}/enrichment`),
  },
  {
    name: 'get_campaign_accounts',
    title: 'Account expansion per company',
    description:
      'Each company in a campaign with its contacts classified as budget holder, pain feeler, ' +
      'blocker or champion; who was contacted, who replied, who is next in line (one contact per ' +
      'company at a time, 21 days apart), and which personas nobody covers yet.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { campaignId: { type: 'string' } },
      required: ['campaignId'],
    },
    run: (client, args) => client.get(`/autogtm/campaigns/${seg(args, 'campaignId')}/accounts`),
  },
  {
    name: 'get_list_health',
    title: 'A campaign’s bounce rate and address verdicts',
    description:
      'Bounces against the 2% stop line, whether the campaign is paused re-verifying its queue ' +
      '(it resumes by itself), and how many sent-to addresses are valid, accept-all, MX-only, ' +
      'invalid or unchecked.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { campaignId: { type: 'string' } },
      required: ['campaignId'],
    },
    run: (client, args) => client.get(`/autogtm/campaigns/${seg(args, 'campaignId')}/list-health`),
  },
  {
    name: 'list_inbox',
    title: 'List conversations',
    description:
      'Every conversation in the workspace, newest first, across campaigns and networks. Each ' +
      'says whether it is waiting on us (need_reply), what the latest reply was labelled ' +
      '(interested, question, referral, not_interested, out_of_office, unsubscribe_request, ' +
      'bounce, other) and whether a drafted answer is waiting. Out-of-office notices and bounces ' +
      'never count as a reply. Team Inbox adds ownership, follow-up dates and queues.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'string',
          enum: ['need_reply', 'replied', 'sent', 'all'],
          description: 'Default all.',
        },
        label: {
          type: 'string',
          description: 'Only conversations whose latest reply has this label.',
        },
        queue: { type: 'string', enum: ['mine', 'overdue'], description: 'Team Inbox queue.' },
        limit: { type: 'number' },
      },
    },
    run: (client, args) =>
      client.get('/inbox', {
        filter: str(args, 'filter') ?? 'all',
        ...(str(args, 'label') ? { label: str(args, 'label') } : {}),
        ...(str(args, 'queue') ? { queue: str(args, 'queue') } : {}),
        limit: String(typeof args.limit === 'number' ? Math.min(args.limit, 200) : 50),
      }),
  },
  {
    name: 'get_thread',
    title: 'Read one conversation',
    description:
      'One conversation, oldest message first: what we sent (the original outbound is marked), ' +
      'what they wrote with its label and how sure the classifier was, and the drafted answer ' +
      'waiting for approval, if any. Quote their words from here, not from memory.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { personId: { type: 'string' } },
      required: ['personId'],
    },
    run: (client, args) => client.get(`/inbox/${seg(args, 'personId')}`),
  },
  {
    name: 'save_inbox_follow_up',
    title: 'Save a conversation follow-up',
    description:
      'Set the owner, due date and next action for a Team Inbox conversation. Get the current ' +
      'revision and assignable owner IDs from get_thread before editing. Complete a follow-up by ' +
      'passing null for dueDate and nextAction. This tool sends no message.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        personId: { type: 'string' },
        ownerUserId: { type: ['string', 'null'] },
        dueDate: { type: ['string', 'null'], description: 'Date as YYYY-MM-DD, UTC.' },
        nextAction: { type: ['string', 'null'] },
        revision: { type: 'integer', minimum: 0 },
      },
      required: ['personId', 'ownerUserId', 'dueDate', 'nextAction', 'revision'],
    },
    run: (client, args) =>
      client.put(`/inbox/${seg(args, 'personId')}/follow-up`, {
        ownerUserId: args.ownerUserId,
        dueDate: args.dueDate,
        nextAction: args.nextAction,
        revision: args.revision,
      }),
  },
  {
    name: 'reply_to_thread',
    title: 'Reply to a conversation',
    description:
      'Send a reply by email to someone who wrote to us. It answers their latest message in the ' +
      'same thread, and goes through the same policy re-check and approval record as a card ' +
      'approved by a human — so a suppressed person, an exhausted budget or a daily limit ' +
      'refuses it here too. Write only what the thread and the offering support.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        personId: { type: 'string' },
        text: { type: 'string', description: 'The message body.' },
        subject: { type: 'string', description: 'Defaults to theirs with "Re:".' },
      },
      required: ['personId', 'text'],
    },
    run: (client, args) =>
      client.post(`/inbox/${seg(args, 'personId')}/reply`, {
        text: require(args, 'text'),
        ...(str(args, 'subject') ? { subject: str(args, 'subject') } : {}),
      }),
  },
  {
    name: 'list_webhooks',
    title: 'List webhook endpoints',
    description:
      'The endpoints this workspace sends events to (generic signed JSON, or Slack), which events ' +
      'each receives, and how its last delivery went. URLs are shown only as a hint and signing ' +
      'secrets are never returned. Also lists every event type that can be subscribed to.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/webhooks'),
  },
  {
    name: 'add_webhook',
    title: 'Add a webhook endpoint',
    description:
      'Send workspace events (reply.received, link.clicked, prospect.created, ' +
      'recommendation.approved, action.sent, cadence.completed, person.suppressed, lead.found) ' +
      'to an https ' +
      'URL: a Zapier, Make or n8n catch hook, your own server, or a Slack incoming webhook with ' +
      'kind "slack". Private and internal addresses are refused. The response carries the signing ' +
      'secret exactly once; deliveries carry Standard Webhooks headers and X-OutreachGraph-Signature: t=<unix>,v1=<hex> ' +
      'over "<t>.<raw body>" with HMAC-SHA256.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'An https URL.' },
        kind: { type: 'string', enum: ['generic', 'slack'], description: 'Default generic.' },
        events: {
          type: 'array',
          items: { type: 'string' },
          description: 'Event types to receive. Omit for all.',
        },
        description: { type: 'string' },
      },
      required: ['url'],
    },
    run: (client, args) =>
      client.post('/webhooks', {
        url: require(args, 'url'),
        kind: str(args, 'kind') === 'slack' ? 'slack' : 'generic',
        ...(Array.isArray(args.events) ? { events: args.events.map(String) } : {}),
        ...(str(args, 'description') ? { description: str(args, 'description') } : {}),
      }),
  },
  {
    name: 'test_webhook',
    title: 'Send a test event to a webhook endpoint',
    description:
      'Sends a signed webhook.test event to one endpoint now and returns how it went ' +
      '(ok, statusCode, error). Only that endpoint receives it.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { webhookId: { type: 'string', description: 'The endpoint id (whk_...).' } },
      required: ['webhookId'],
    },
    run: (client, args) => client.post(`/webhooks/${seg(args, 'webhookId')}/test`, {}),
  },
  {
    name: 'rotate_webhook_secret',
    title: 'Rotate a webhook signing secret',
    description:
      'Replaces an endpoint signing secret and returns the new one exactly once. The old secret ' +
      'stops working at once, so update the receiver straight after.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { webhookId: { type: 'string', description: 'The endpoint id (whk_...).' } },
      required: ['webhookId'],
    },
    run: (client, args) => client.post(`/webhooks/${seg(args, 'webhookId')}/rotate`, {}),
  },
  {
    name: 'remove_webhook',
    title: 'Remove a webhook endpoint',
    description: 'Deletes an endpoint, its stored URL and secret, and its delivery log.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { webhookId: { type: 'string', description: 'The endpoint id (whk_...).' } },
      required: ['webhookId'],
    },
    run: (client, args) => {
      if (!client.delete) throw new Error('this client cannot delete');
      return client.delete(`/webhooks/${seg(args, 'webhookId')}`);
    },
  },
  {
    name: 'list_webhook_deliveries',
    title: 'List webhook deliveries',
    description:
      'The delivery log: each event sent (or still being retried), its status, HTTP status and ' +
      'error. Pass webhookId for one endpoint.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { webhookId: { type: 'string' } },
    },
    run: (client, args) =>
      client.get(
        str(args, 'webhookId')
          ? `/webhooks/${encodeURIComponent(str(args, 'webhookId')!)}/deliveries`
          : '/webhooks/deliveries',
      ),
  },
  {
    name: 'draft_posts_from_link',
    title: 'Draft social posts about a link',
    description:
      'Reads a web page and writes one post per network about it, in the workspace voice and sized to ' +
      "each network's norms: LinkedIn (default), X, Reddit (title, subreddit, first comment), Hacker News " +
      '(title, optional first comment), Facebook, Bluesky, Mastodon, Threads. Each comes back as a hand-off ' +
      'card: the text to paste, a character count against the limit, a URL that opens the network composer ' +
      'prefilled, and numbered steps. Nothing is posted: a person posts each one and marks it done. If the ' +
      'page cannot be read, pass notes describing it.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The page to post about' },
        networks: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'linkedin',
              'x',
              'reddit',
              'hackernews',
              'facebook',
              'bluesky',
              'mastodon',
              'threads',
            ],
          },
          description: 'Defaults to ["linkedin"]',
        },
        offeringId: {
          type: 'string',
          description: 'Whose voice to write in; defaults to the product whose site the link is on',
        },
        notes: { type: 'string', description: 'An angle, a call to action, what to leave out' },
      },
      required: ['url'],
    },
    run: (client, args) =>
      client.post('/link-posts', {
        url: require(args, 'url'),
        ...(Array.isArray(args.networks) ? { networks: args.networks } : {}),
        ...(str(args, 'offeringId') ? { offeringId: str(args, 'offeringId') } : {}),
        ...(str(args, 'notes') ? { notes: str(args, 'notes') } : {}),
      }),
  },
  {
    name: 'content_radar_overview',
    title: 'Content Radar: every product radar',
    description:
      "Each product's Content Radar: the terms, audience subreddits and tags it reads, its sources " +
      '(Hacker News, Bluesky, dev.to, Mastodon, Reddit), whether it drafts on its own, the networks it ' +
      'drafts for, the last scan and how many references it holds. The radar runs daily by itself: it ' +
      'finds the best performing posts of the last 30 days, names each hook, and turns up to three a day ' +
      'into posts (Bluesky, Mastodon and LinkedIn auto-post; X and Reddit wait for a person), a short-video ' +
      'storyboard and an image card.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/content-radar'),
  },
  {
    name: 'configure_content_radar',
    title: "Change a product's Content Radar",
    description:
      'Sets what a product radar reads and does: terms (phrases searched on HN and Bluesky and turned ' +
      'into dev.to/Mastodon tags), subreddits (its audience; their best posts count whatever they say), ' +
      'tags, sources, the networks Create drafts for, enabled, and autoDraft (daily posts on its own).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        offeringId: { type: 'string' },
        terms: { type: 'array', items: { type: 'string' } },
        subreddits: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        sources: {
          type: 'array',
          items: { type: 'string', enum: ['hackernews', 'bluesky', 'devto', 'mastodon', 'reddit'] },
        },
        networks: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'linkedin',
              'x',
              'reddit',
              'hackernews',
              'facebook',
              'bluesky',
              'mastodon',
              'threads',
            ],
          },
        },
        enabled: { type: 'boolean' },
        autoDraft: { type: 'boolean' },
      },
      required: ['offeringId'],
    },
    run: (client, args) => {
      const offeringId = require(args, 'offeringId');
      const body: Record<string, unknown> = {};
      for (const key of ['terms', 'subreddits', 'tags', 'sources', 'networks'] as const) {
        if (Array.isArray(args[key])) body[key] = args[key];
      }
      if (typeof args.enabled === 'boolean') body.enabled = args.enabled;
      if (typeof args.autoDraft === 'boolean') body.autoDraft = args.autoDraft;
      return client.put(`/content-radar/radars/${encodeURIComponent(offeringId)}`, body);
    },
  },
  {
    name: 'scan_content_radar',
    title: "Run a product's Content Radar now",
    description:
      'Reads every source and followed account for one product now (it runs daily anyway), stores new ' +
      'posts with their likes, reposts and comments, and names their hooks.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { offeringId: { type: 'string' } },
      required: ['offeringId'],
    },
    run: (client, args) => client.post(`/content-radar/radars/${seg(args, 'offeringId')}/scan`, {}),
  },
  {
    name: 'list_content_references',
    title: 'What got attention in the niche',
    description:
      'References the Content Radar found, most engaging first (or newest with sort: recent): the post, ' +
      'its numbers, where it came from, and its hook (type, why it worked, an angle for the product; ' +
      'judged false means the wording guessed it). Status feed (default: new and saved), new, saved, used ' +
      'or dismissed; filter by product, source, hook type, origin (keyword, follow, manual) or collection.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        offeringId: { type: 'string' },
        source: { type: 'string' },
        hook: { type: 'string' },
        origin: { type: 'string', enum: ['keyword', 'follow', 'manual'] },
        status: { type: 'string', enum: ['feed', 'new', 'saved', 'used', 'dismissed'] },
        collection: { type: 'string' },
        sort: { type: 'string', enum: ['lift', 'engagement', 'recent'] },
        limit: { type: 'number' },
      },
    },
    run: (client, args) =>
      client.get('/content-radar/references', {
        offeringId: str(args, 'offeringId'),
        source: str(args, 'source'),
        hook: str(args, 'hook'),
        origin: str(args, 'origin'),
        status: str(args, 'status'),
        collection: str(args, 'collection'),
        sort: str(args, 'sort'),
        ...(typeof args.limit === 'number' ? { limit: String(args.limit) } : {}),
      }),
  },
  {
    name: 'add_content_reference',
    title: 'Save a post as a reference',
    description:
      'Saves a post found elsewhere (any URL, including TikTok, Instagram or X, which the radar cannot ' +
      'read itself) as a reference: pass text when the page needs a login. Its hook is named at once.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        offeringId: { type: 'string' },
        text: { type: 'string', description: 'The post text, when the page cannot be read' },
        title: { type: 'string' },
        collection: { type: 'string' },
      },
      required: ['url'],
    },
    run: (client, args) =>
      client.post('/content-radar/references', {
        url: require(args, 'url'),
        ...(str(args, 'offeringId') ? { offeringId: str(args, 'offeringId') } : {}),
        ...(str(args, 'text') ? { text: str(args, 'text') } : {}),
        ...(str(args, 'title') ? { title: str(args, 'title') } : {}),
        ...(str(args, 'collection') ? { collection: str(args, 'collection') } : {}),
      }),
  },
  {
    name: 'update_content_reference',
    title: 'Save, file or dismiss a reference',
    description:
      'Sets a reference status (new, saved, used, dismissed), files it in a collection ' +
      '("Hooks to try", "Launch ideas"; filing saves it), or moves it to another product. Saved ' +
      'references are drafted from first.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        referenceId: { type: 'string' },
        status: { type: 'string', enum: ['new', 'saved', 'used', 'dismissed'] },
        collection: { type: 'string' },
        offeringId: { type: 'string' },
      },
      required: ['referenceId'],
    },
    run: (client, args) => {
      const referenceId = require(args, 'referenceId');
      if (!client.patch) throw new Error('this client cannot edit references');
      return client.patch(`/content-radar/references/${encodeURIComponent(referenceId)}`, {
        ...(str(args, 'status') ? { status: str(args, 'status') } : {}),
        ...(str(args, 'collection') ? { collection: str(args, 'collection') } : {}),
        ...(str(args, 'offeringId') ? { offeringId: str(args, 'offeringId') } : {}),
      });
    },
  },
  {
    name: 'create_from_reference',
    title: 'Turn a reference into posts, a storyboard and an image card',
    description:
      "Borrows a reference's hook and structure (never its words) for the product: one post per network " +
      '(hand-off cards in Manual posts; Bluesky, Mastodon and LinkedIn are auto-posted by the myna cron, ' +
      'X and Reddit wait for a person), a 15-35 s storyboard (hook, story, invitation) and a 1080x1350 ' +
      'image card served as SVG. formats picks any of posts, storyboard, image.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        referenceId: { type: 'string' },
        offeringId: { type: 'string' },
        networks: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'linkedin',
              'x',
              'reddit',
              'hackernews',
              'facebook',
              'bluesky',
              'mastodon',
              'threads',
            ],
          },
        },
        formats: {
          type: 'array',
          items: { type: 'string', enum: ['posts', 'storyboard', 'image'] },
        },
      },
      required: ['referenceId'],
    },
    run: (client, args) =>
      client.post(`/content-radar/references/${seg(args, 'referenceId')}/create`, {
        ...(str(args, 'offeringId') ? { offeringId: str(args, 'offeringId') } : {}),
        ...(Array.isArray(args.networks) ? { networks: args.networks } : {}),
        ...(Array.isArray(args.formats) ? { formats: args.formats } : {}),
      }),
  },
  {
    name: 'follow_content_account',
    title: 'Follow a competitor or creator',
    description:
      'Adds an account whose posts every radar scan reads (Bluesky, Mastodon user@instance, Hacker News, ' +
      'Reddit, dev.to; a profile URL works too). kind: competitor (default), creator or audience. Leave ' +
      'offeringId out to read it for every product.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        network: { type: 'string', enum: ['bluesky', 'mastodon', 'hackernews', 'reddit', 'devto'] },
        handle: { type: 'string' },
        offeringId: { type: 'string' },
        label: { type: 'string' },
        kind: { type: 'string', enum: ['competitor', 'creator', 'audience'] },
      },
      required: ['network', 'handle'],
    },
    run: (client, args) =>
      client.post('/content-radar/follows', {
        network: require(args, 'network'),
        handle: require(args, 'handle'),
        ...(str(args, 'offeringId') ? { offeringId: str(args, 'offeringId') } : {}),
        ...(str(args, 'label') ? { label: str(args, 'label') } : {}),
        ...(str(args, 'kind') ? { kind: str(args, 'kind') } : {}),
      }),
  },
  {
    name: 'unfollow_content_account',
    title: 'Stop following an account',
    description: 'Removes a followed account (id from list_content_follows).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { followId: { type: 'string' } },
      required: ['followId'],
    },
    run: (client, args) => {
      const followId = require(args, 'followId');
      if (!client.delete) throw new Error('this client cannot delete');
      return client.delete(`/content-radar/follows/${encodeURIComponent(followId)}`);
    },
  },
  {
    name: 'list_content_follows',
    title: 'Accounts the Content Radar follows',
    description: 'Followed competitors and creators, with when each was last read and any error.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/content-radar/follows'),
  },
  {
    name: 'list_studio_assets',
    title: 'Storyboards and image cards',
    description:
      'Short-video storyboards (scenes with on-screen text, voiceover, shot, seconds) and image cards ' +
      '(headline, support line, caption; imagePath is the SVG under /api/v1) the radar made, newest first.',
    readOnly: true,
    inputSchema: { type: 'object', properties: { offeringId: { type: 'string' } } },
    run: (client, args) =>
      client.get('/content-radar/assets', { offeringId: str(args, 'offeringId') }),
  },
  {
    name: 'set_campaign_source',
    title: 'Set the URL a campaign posts from',
    description:
      "Every campaign reads a source URL every 6 hours (its product's site unless set): new items in its " +
      'feed (or the feed the page links to), or a change to a plain page, are drafted into hand-off posts ' +
      "in the campaign's voice for its target customer. Set the URL and the networks to draft for; " +
      'check: true reads it now. Nothing is posted: a person posts each card.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string' },
        sourceUrl: { type: 'string', description: 'A blog, feed or page URL' },
        postNetworks: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'linkedin',
              'x',
              'reddit',
              'hackernews',
              'facebook',
              'bluesky',
              'mastodon',
              'threads',
            ],
          },
        },
        check: { type: 'boolean', description: 'Read the source now' },
      },
      required: ['campaignId'],
    },
    run: async (client, args) => {
      const path = `/campaigns/${seg(args, 'campaignId')}`;
      if (str(args, 'sourceUrl') || Array.isArray(args.postNetworks)) {
        if (!client.patch) throw new Error('this client cannot edit campaigns');
        await client.patch(path, {
          ...(str(args, 'sourceUrl') ? { sourceUrl: str(args, 'sourceUrl') } : {}),
          ...(Array.isArray(args.postNetworks) ? { postNetworks: args.postNetworks } : {}),
        });
      }
      if (args.check === true) return client.post(`${path}/source/check`, {});
      return client.get(path);
    },
  },
  {
    name: 'list_link_posts',
    title: 'List drafted posts about links',
    description:
      'The hand-off cards drafted from links, newest first: network, text, title, character count and ' +
      'limit, the composer URL and the steps. status: open (default), done, skipped or all.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['open', 'done', 'skipped', 'all'] } },
    },
    run: (client, args) => client.get('/link-posts', { status: str(args, 'status') ?? 'open' }),
  },
  {
    name: 'regenerate_link_post',
    title: 'Rewrite one drafted post',
    description:
      'Writes one card again from the page it was drafted from, with a new angle; notes steer it.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, notes: { type: 'string' } },
      required: ['id'],
    },
    run: (client, args) =>
      client.post(
        `/link-posts/${seg(args, 'id')}/regenerate`,
        str(args, 'notes') ? { notes: str(args, 'notes') } : {},
      ),
  },
  {
    name: 'mark_link_post',
    title: 'Mark a drafted post done or skipped',
    description:
      'Records that a person posted the card (done, optionally with the URL of the live post) or decided ' +
      'not to (skipped). Only call done after a human confirms they posted it.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        outcome: { type: 'string', enum: ['done', 'skipped'] },
        postedUrl: { type: 'string' },
      },
      required: ['id', 'outcome'],
    },
    run: (client, args) => {
      const id = seg(args, 'id');
      return require(args, 'outcome') === 'skipped'
        ? client.post(`/link-posts/${id}/skip`, {})
        : client.post(
            `/link-posts/${id}/done`,
            str(args, 'postedUrl') ? { postedUrl: str(args, 'postedUrl') } : {},
          );
    },
  },
  {
    name: 'get_site_audit',
    title: "Get a lead's homepage audit",
    description:
      "The latest seo.rank audit of a prospect's company homepage: score (0-100), grade, the " +
      'top fixes in order of impact, and when it was checked. Stored evidence, so an issue on ' +
      'their homepage may be cited as an outreach angle when it fits what you offer. Set ' +
      'refresh to queue a fresh audit (it runs within a minute or so).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        personId: { type: 'string' },
        refresh: { type: 'boolean', description: 'Queue a fresh audit now.' },
      },
      required: ['personId'],
    },
    run: (client, args) => {
      const path = `/people/${seg(args, 'personId')}/site-audit`;
      return args.refresh === true ? client.post(path, {}) : client.get(path);
    },
  },
  {
    name: 'site_audit_stats',
    title: 'Site audit progress',
    description:
      'How far the seo.rank audit of every lead homepage has got: companies, audited, refused, ' +
      'retrying, never audited, audited in the last 24 hours, queued, average score.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/site-audits/stats'),
  },

  // ------------------------------------------------------------ workflows
  //
  // Custom workflows (PRD-ECO §14). The same /api/v1/workflows routes the web
  // app and `og` use: a workflow an agent creates is a draft until published,
  // a dry run sends nothing, and a run's sends still pass the policy engine.
  {
    name: 'list_workflows',
    title: 'List workflows',
    description:
      'Saved workflows with their state, published and current version, last run status, and ' +
      'failures this week.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: async (client) => {
      const result = (await client.get('/workflows')) as { workflows?: Record<string, unknown>[] };
      return {
        ...result,
        // The step graph and plan of every workflow at once is most of a
        // model's context. get_workflow has them.
        workflows: (result.workflows ?? []).map(
          ({ plan: _plan, definition: _definition, settings: _settings, ...workflow }) => workflow,
        ),
      };
    },
  },
  {
    name: 'get_workflow',
    title: 'Inspect a workflow',
    description:
      'One workflow: its typed step graph, the plan in dependency order (what each step does and ' +
      'which existing feature it reuses), the schedule and recent runs.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' } },
      required: ['workflowId'],
    },
    run: (client, args) => client.get(`/workflows/${seg(args, 'workflowId')}`),
  },
  {
    name: 'create_workflow',
    title: 'Create a workflow',
    description:
      'Create a draft workflow from a plain-English description, or from a template ' +
      '(templateId "engineering-contract-acquisition"). Returns the plan. Nothing runs until it ' +
      'is published, and approval stays "review every send" unless the description explicitly ' +
      'asks for unattended sending.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What the workflow should do, in English.' },
        templateId: { type: 'string' },
        name: { type: 'string' },
      },
    },
    run: (client, args) =>
      client.post('/workflows', {
        ...(str(args, 'prompt') ? { prompt: str(args, 'prompt') } : {}),
        ...(str(args, 'templateId') ? { templateId: str(args, 'templateId') } : {}),
        ...(str(args, 'name') ? { name: str(args, 'name') } : {}),
      }),
  },
  {
    name: 'edit_workflow',
    title: 'Edit a workflow in English',
    description:
      'Apply a plain-English change ("make it 100 a day, add Canada") as a new version. The ' +
      'published version keeps running until publish_workflow is called.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' }, instruction: { type: 'string' } },
      required: ['workflowId', 'instruction'],
    },
    run: (client, args) => {
      if (!client.patch) throw new Error('this client cannot edit');
      return client.patch(`/workflows/${seg(args, 'workflowId')}`, {
        instruction: require(args, 'instruction'),
      });
    },
  },
  {
    name: 'dry_run_workflow',
    title: 'Dry-run a workflow',
    description:
      'Preview a run without sending anything: per-step checks, matched job postings, and for ' +
      'each person the address on file, the evidence, and the send / no-send decision from the ' +
      'policy engine and de-duplication.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' } },
      required: ['workflowId'],
    },
    run: (client, args) => client.post(`/workflows/${seg(args, 'workflowId')}/dry-run`, {}),
  },
  {
    name: 'publish_workflow',
    title: 'Publish a workflow',
    description: 'Make the current version the one that runs, and switch the workflow on.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' } },
      required: ['workflowId'],
    },
    run: (client, args) => client.post(`/workflows/${seg(args, 'workflowId')}/publish`, {}),
  },
  {
    name: 'run_workflow',
    title: 'Run a workflow now',
    description:
      'Start one run of the published version. Returns the run id at once (a run takes minutes); ' +
      'read its per-step log with list_workflow_runs. It feeds the campaign; it never sends ' +
      'directly — sends go through the approval queue or autopilot, policy-checked.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' } },
      required: ['workflowId'],
    },
    run: (client, args) => client.post(`/workflows/${seg(args, 'workflowId')}/run`, {}),
  },
  {
    name: 'pause_workflow',
    title: 'Pause a workflow',
    description: 'Stop scheduled runs and the campaign’s sending until resumed.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' } },
      required: ['workflowId'],
    },
    run: (client, args) => client.post(`/workflows/${seg(args, 'workflowId')}/pause`, {}),
  },
  {
    name: 'resume_workflow',
    title: 'Resume a workflow',
    description: 'Resume a paused workflow on its schedule.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' } },
      required: ['workflowId'],
    },
    run: (client, args) => client.post(`/workflows/${seg(args, 'workflowId')}/resume`, {}),
  },
  {
    name: 'list_workflow_runs',
    title: 'Workflow run history',
    description:
      'Runs of one workflow, newest first, or one run (runId) with its per-step log: what each ' +
      'step did, skipped or failed and why, its idempotency key, and the run’s errors.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' }, runId: { type: 'string' } },
      required: ['workflowId'],
    },
    run: (client, args) => {
      const base = `/workflows/${seg(args, 'workflowId')}/runs`;
      const runId = str(args, 'runId');
      return client.get(runId ? `${base}/${encodeURIComponent(runId)}` : base);
    },
  },
  {
    name: 'cancel_workflow_run',
    title: 'Cancel a workflow run',
    description: 'Cancel a running run or a pending retry. Steps already done stay done.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' }, runId: { type: 'string' } },
      required: ['workflowId', 'runId'],
    },
    run: (client, args) =>
      client.post(`/workflows/${seg(args, 'workflowId')}/runs/${seg(args, 'runId')}/cancel`, {}),
  },
  {
    name: 'redeem_credit_code',
    title: 'Redeem a credit code',
    description:
      'Redeem an OG-XXXX-XXXX-XXXX-XXXX credit code for prospect credits on this organization ' +
      '(the balance credit packs fill). Each code works once per person. Returns {ok, prospects, ' +
      'remaining} or an error: invalid, expired, used_up, already_redeemed, revoked.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string', description: 'The credit code.' } },
      required: ['code'],
    },
    run: (client, args) => client.post('/credits/redeem', { code: require(args, 'code') }),
  },
  {
    name: 'list_invites',
    title: 'List my invites',
    description:
      'Your invite quota (3 per account), the invites made so far and whether each was ' +
      'accepted, and your open ?ref= link.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/invites'),
  },
  {
    name: 'create_invite',
    title: 'Make an invite',
    description:
      'Spend one of your invites: returns a single-use /i/<code> link (shown once, valid 30 ' +
      'days, new accounts only). When the invitee confirms their email both of you get prospect ' +
      'credits.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { note: { type: 'string', description: 'Who it is for; only you see it.' } },
    },
    run: (client, args) => client.post('/invites', { note: str(args, 'note') ?? '' }),
  },
  {
    name: 'get_intro_card',
    title: 'Get your intro card',
    description:
      'Your own card for member introductions: display name, headline, who you want to meet, ' +
      'what you can offer, topics, and whether it is open. Closed by default; other members ' +
      'see it only while it is open.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/intros/card'),
  },
  {
    name: 'set_intro_card',
    title: 'Edit, open or close your intro card',
    description:
      'Write your intro card and switch it on or off. Fields left out keep their value. Opening ' +
      '(`open: true`) needs a verified account email plus displayName, lookingFor and canOffer, ' +
      'and puts the card in front of other members; an accepted introduction then shares your ' +
      'account email with that one person. Show the person the card text before opening it. ' +
      'Closing takes you out of the pool and makes your pending requests unacceptable.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        open: { type: 'boolean', description: 'true joins the pool, false leaves it.' },
        displayName: { type: 'string', description: 'The name other members see.' },
        headline: { type: 'string', description: 'One line: role and what you are building.' },
        lookingFor: {
          type: 'string',
          description: 'Who you want to meet and why, in plain words. Matching reads this.',
        },
        canOffer: {
          type: 'string',
          description: 'What you can do for the people you meet. Matching reads this too.',
        },
        topics: { type: 'array', items: { type: 'string' }, description: 'Up to 12 topics.' },
      },
    },
    run: (client, args) => {
      const body: Record<string, unknown> = {};
      if (typeof args.open === 'boolean') body.open = args.open;
      for (const key of ['displayName', 'headline', 'lookingFor', 'canOffer'] as const) {
        if (typeof args[key] === 'string') body[key] = args[key];
      }
      if (Array.isArray(args.topics)) {
        body.topics = args.topics.filter((t): t is string => typeof t === 'string');
      }
      return client.put('/intros/card', body);
    },
  },
  {
    name: 'find_intro_matches',
    title: 'Find people to be introduced to',
    description:
      'Other members worth meeting, best first, ranked by a deterministic overlap between what ' +
      'you asked for and what they offer (and the reverse). Each match carries the words that ' +
      'produced it, so you can say why. Shows their card only: never an email. Requires your ' +
      'own card to be open. Only members who opened a card appear; prospects never do.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Maximum to return (default 10).' } },
    },
    run: (client, args) =>
      client.get('/intros/matches', {
        limit: String(typeof args.limit === 'number' ? Math.min(args.limit, 50) : 10),
      }),
  },
  {
    name: 'request_intro',
    title: 'Ask for an introduction',
    description:
      'Ask one member, by card id from find_intro_matches, to be introduced. They see your card ' +
      'and your note and decide; neither side gets an address unless they accept. Show the ' +
      'person the note and who it goes to before calling this. Five requests a day; a person ' +
      'who has declined is not askable again.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'The other card, `itp_...`.' },
        note: { type: 'string', description: 'Why you are asking. They decide on this.' },
      },
      required: ['cardId', 'note'],
    },
    run: (client, args) =>
      client.post('/intros/requests', {
        cardId: require(args, 'cardId'),
        note: require(args, 'note'),
      }),
  },
  {
    name: 'list_intros',
    title: 'List introduction requests',
    description:
      'Introduction requests you sent and received, newest first, with status (pending, ' +
      'accepted, declined, withdrawn, expired). An accepted one includes `contact.email` for ' +
      'the other person; nothing else does.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        box: { type: 'string', enum: ['incoming', 'outgoing'], description: 'One direction.' },
      },
    },
    run: (client, args) =>
      client.get('/intros/requests', str(args, 'box') ? { box: str(args, 'box') } : {}),
  },
  {
    name: 'respond_to_intro',
    title: 'Accept, decline or withdraw an introduction',
    description:
      'Answer a request you received (`accept` or `decline`) or take back one you sent ' +
      '(`withdraw`). Accepting shares your account email with the requester and theirs with ' +
      'you, and cannot be undone: ask the person before accepting. Declining is final for the ' +
      'pair and is not announced to the requester.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: '`itr_...` from list_intros.' },
        response: { type: 'string', enum: ['accept', 'decline', 'withdraw'] },
      },
      required: ['requestId', 'response'],
    },
    run: (client, args) => {
      const response = require(args, 'response');
      if (!['accept', 'decline', 'withdraw'].includes(response)) {
        throw new Error('response is accept, decline or withdraw');
      }
      return client.post(`/intros/requests/${seg(args, 'requestId')}/${response}`);
    },
  },
  // ------------------------------------------------------------------ crm
  {
    name: 'crm_summary',
    title: 'What needs doing in the CRM',
    description:
      'Start here. The pipeline by stage (deal count and value), reminders due within 24 hours, ' +
      'booked PairUX calls in the next 14 days, and open deals with no activity for 14 days. ' +
      'Use it to decide what to follow up on before reading individual deals.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/crm/summary'),
  },
  {
    name: 'crm_sync',
    title: 'Pull outreach into the CRM now',
    description:
      'Copies what outreach did into the CRM: every person messaged becomes a deal at contacted, ' +
      'replies move it to replied (or lost when they said no), bounces and opt-outs close it, and ' +
      'each message is logged on the timeline. Also links hand-made and booked deals to known ' +
      'people by email. Runs on its own every worker tick; call it to see results immediately.',
    readOnly: false,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.post('/crm/sync', {}),
  },
  {
    name: 'list_deals',
    title: 'List CRM deals',
    description:
      'Deals in this workspace, most recently updated first. Filter by stage ' +
      '(lead, contacted, replied, meeting, proposal, won, lost), exact contact email, or a ' +
      'search over title, name, company and email. Check by email before creating a deal so ' +
      'you do not make a duplicate.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        stage: { type: 'string' },
        email: { type: 'string' },
        q: { type: 'string', description: 'Free-text search.' },
        limit: { type: 'number' },
      },
    },
    run: (client, args) =>
      client.get('/crm/deals', {
        stage: str(args, 'stage'),
        email: str(args, 'email'),
        q: str(args, 'q'),
        limit: String(typeof args.limit === 'number' ? args.limit : 50),
      }),
  },
  {
    name: 'get_deal',
    title: 'Read one deal',
    description:
      'One deal with its whole timeline (notes, call notes, meetings, stage changes), its ' +
      'reminders and its booked calls.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { dealId: { type: 'string' } },
      required: ['dealId'],
    },
    run: (client, args) => client.get(`/crm/deals/${seg(args, 'dealId')}`),
  },
  {
    name: 'save_deal',
    title: 'Create or update a deal',
    description:
      'Without dealId, creates a deal (needs a title, contactName, company or contactEmail; an ' +
      'optional note becomes its first timeline entry). With dealId, updates only the fields ' +
      'given; a stage change is recorded on the timeline. value is in dollars, valueCents in ' +
      'cents. Stages: lead, contacted, replied, meeting, proposal, won, lost.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        dealId: { type: 'string' },
        title: { type: 'string' },
        contactName: { type: 'string' },
        contactEmail: { type: 'string' },
        company: { type: 'string' },
        personId: { type: 'string', description: 'Link to an OutreachGraph prospect.' },
        stage: { type: 'string' },
        value: { type: 'number' },
        valueCents: { type: 'number' },
        nextStep: { type: 'string' },
        note: { type: 'string', description: 'Create only: a first note.' },
      },
    },
    run: (client, args) => {
      const body: Record<string, unknown> = {};
      for (const key of [
        'title',
        'contactName',
        'contactEmail',
        'company',
        'personId',
        'stage',
        'value',
        'valueCents',
        'nextStep',
        'note',
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      const dealId = str(args, 'dealId');
      if (!dealId) return client.post('/crm/deals', body);
      delete body.note;
      if (!client.patch) throw new Error('this client cannot PATCH');
      return client.patch(`/crm/deals/${seg(args, 'dealId')}`, body);
    },
  },
  {
    name: 'log_activity',
    title: 'Log a note or call notes on a deal',
    description:
      'Adds a timeline entry to a deal: kind note (default), call, meeting or email. Use call ' +
      'for call notes and pass durationMinutes; occurredAt defaults to now.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        dealId: { type: 'string' },
        kind: { type: 'string', enum: ['note', 'call', 'meeting', 'email'] },
        body: { type: 'string' },
        occurredAt: { type: 'string', description: 'ISO date-time.' },
        durationMinutes: { type: 'number' },
      },
      required: ['dealId', 'body'],
    },
    run: (client, args) =>
      client.post(`/crm/deals/${seg(args, 'dealId')}/activities`, {
        kind: str(args, 'kind') ?? 'note',
        body: require(args, 'body'),
        ...(str(args, 'occurredAt') ? { occurredAt: str(args, 'occurredAt') } : {}),
        ...(typeof args.durationMinutes === 'number'
          ? { durationMinutes: args.durationMinutes }
          : {}),
      }),
  },
  {
    name: 'list_reminders',
    title: 'List CRM reminders',
    description: 'Reminders, soonest first. status: open (default), done or all.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['open', 'done', 'all'] } },
    },
    run: (client, args) => client.get('/crm/reminders', { status: str(args, 'status') }),
  },
  {
    name: 'add_reminder',
    title: 'Set a reminder',
    description:
      'A dated to-do, optionally on a deal. When it falls due, OutreachGraph emails it once to ' +
      'the assignee (the caller by default).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        dueAt: { type: 'string', description: 'ISO date-time.' },
        dealId: { type: 'string' },
      },
      required: ['title', 'dueAt'],
    },
    run: (client, args) =>
      client.post('/crm/reminders', {
        title: require(args, 'title'),
        dueAt: require(args, 'dueAt'),
        ...(str(args, 'dealId') ? { dealId: str(args, 'dealId') } : {}),
      }),
  },
  {
    name: 'complete_reminder',
    title: 'Mark a reminder done (or reopen it)',
    description: 'done: true closes it and notes it on the deal; done: false reopens it.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { reminderId: { type: 'string' }, done: { type: 'boolean' } },
      required: ['reminderId'],
    },
    run: (client, args) => {
      if (!client.patch) throw new Error('this client cannot PATCH');
      return client.patch(`/crm/reminders/${seg(args, 'reminderId')}`, {
        done: args.done !== false,
      });
    },
  },
  {
    name: 'get_booking_page',
    title: 'Your public booking page',
    description:
      'Your Calendly-style page at outreachgraph.com/calendar/<handle>: handle, title, length, ' +
      'timezone, weekly availability. Every booking on it is a private PairUX call and lands ' +
      'in the CRM as a deal at the meeting stage. page is null until you create one.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.get('/calendar/page'),
  },
  {
    name: 'set_booking_page',
    title: 'Create or edit your booking page',
    description:
      'Fields left out keep their value. availability is weekly windows in the page timezone, ' +
      'e.g. {"mon":[{"start":"09:00","end":"17:00"}]}. durationMinutes: 15, 20, 30, 45, 60 or ' +
      '90. Set active false to take the page down.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        hostName: { type: 'string' },
        durationMinutes: { type: 'number' },
        timezone: { type: 'string', description: 'IANA zone, e.g. America/Los_Angeles.' },
        availability: { type: 'object' },
        bufferMinutes: { type: 'number' },
        minNoticeMinutes: { type: 'number' },
        maxDaysAhead: { type: 'number' },
        active: { type: 'boolean' },
      },
    },
    run: (client, args) => {
      const body: Record<string, unknown> = {};
      for (const key of [
        'handle',
        'title',
        'description',
        'hostName',
        'durationMinutes',
        'timezone',
        'availability',
        'bufferMinutes',
        'minNoticeMinutes',
        'maxDaysAhead',
        'active',
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return client.put('/calendar/page', body);
    },
  },
  {
    name: 'list_bookings',
    title: 'Calls booked on your page',
    description:
      'Booked PairUX calls: scope upcoming (default), past or all. Each has the guest, the ' +
      'time, the meeting link and the deal it belongs to.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { scope: { type: 'string', enum: ['upcoming', 'past', 'all'] } },
    },
    run: (client, args) => client.get('/calendar/bookings', { scope: str(args, 'scope') }),
  },
  {
    name: 'cancel_booking',
    title: 'Cancel a booked call',
    description:
      'Cancels a call booked on your page and emails the guest a link to pick another time. ' +
      'Confirm with the person first.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { bookingId: { type: 'string' } },
      required: ['bookingId'],
    },
    run: (client, args) => client.post(`/calendar/bookings/${seg(args, 'bookingId')}/cancel`),
  },
];

/**
 * Tools whose effect cannot be taken back: a message that leaves, a person who
 * can never be contacted again, a row or a secret that is gone.
 */
const DESTRUCTIVE: ReadonlySet<string> = new Set([
  'approve',
  'reply_to_thread',
  'suppress',
  'cancel_booking',
  'cancel_workflow_run',
  'remove_webhook',
  'rotate_webhook_secret',
  'unfollow_content_account',
  'update_job_post',
  'respond_to_intro',
]);

/** Tools that act on, or read from, something beyond the workspace. */
const OUTSIDE: ReadonlySet<string> = new Set([
  'approve',
  'reply_to_thread',
  'cancel_booking',
  'share_link',
  'check_mailbox_dns',
  'customers_behind',
  'create_campaign',
  'set_campaign_status',
  'start_product_campaigns',
  'publish_workflow',
  'run_workflow',
  'resume_workflow',
  'run_planner',
  'set_planner',
  'add_prospect',
  'add_people_from_social',
  'pick_imported_leads',
  'enrich_campaign_leads',
  'get_site_audit',
  'create_buyer_lead_monitor',
  'update_buyer_lead_monitor',
  'scan_buyer_lead_monitor',
  'preview_buyer_conversations',
  'campaign_hubs',
  'watch_audience',
  'scan_ideas',
  'build_idea',
  'search_job_posts',
  'add_job_posts',
  'find_job_post_contacts',
  'publish_openprofile',
  'update_openprofile',
  'add_webhook',
  'test_webhook',
  'draft_posts_from_link',
  'regenerate_link_post',
  'set_campaign_source',
  'scan_content_radar',
  'add_content_reference',
  'follow_content_account',
  'set_intro_card',
  'request_intro',
  'respond_to_intro',
  'set_booking_page',
]);

export function isDestructive(tool: ToolDefinition): boolean {
  return !tool.readOnly && DESTRUCTIVE.has(tool.name);
}

export function reachesOutside(tool: ToolDefinition): boolean {
  return OUTSIDE.has(tool.name);
}

export function toolByName(name: string): ToolDefinition | undefined {
  return TOOLS.find((tool) => tool.name === name);
}

/**
 * Runs a tool and always returns a promise.
 *
 * Argument validation happens before the first await, so a missing argument
 * throws synchronously out of an arrow declared to return a promise. Every
 * caller today wraps the call in try/catch and is fine; this exists so the
 * next one does not have to know that.
 */
export async function runTool(
  tool: ToolDefinition,
  client: ApiClient,
  args: Record<string, unknown>,
): Promise<unknown> {
  return tool.run(client, args);
}
