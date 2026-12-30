/**
 * The MCP surface, and the claim it exists to make.
 *
 * The claim is that an agent driving these tools cannot be talked into
 * breaking a platform's terms. That is not a property of a prompt, so it is
 * not tested by reading one — it is a property of *where the decision is
 * made*. These tests pin the two things that make it true: every mutation
 * leaves as an HTTP call to `/api/v1`, and a refusal comes back as final
 * rather than as something worth retrying.
 */

import { describe, expect, test } from 'bun:test';
import { ApiError, configFromEnv, createClient, type FetchLike } from './client';
import { runTool, TOOLS, toolByName } from './tools';
import { describe as describeError } from './index';

const CONFIG = {
  baseUrl: 'https://api.test',
  token: 'tok_secret',
  workspaceId: 'wsp_1',
  organizationId: 'org_1',
};

function recorder(response: () => Response) {
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];

  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return response();
  };

  return { fetchImpl, calls };
}

function ok(body: unknown = { ok: true }) {
  return () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
}

function denied() {
  return () =>
    new Response(
      JSON.stringify({
        error: {
          code: 'policy_denied',
          message: 'Automated messaging is prohibited; open the profile yourself.',
          details: { gate: 'capability_mode', decision: 'manual_only' },
        },
      }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    );
}

describe('configFromEnv', () => {
  test('names every missing variable at once', () => {
    // Half-configured is worse than unconfigured: it fails later, on a call,
    // where the error reaches an agent rather than the person who set it up.
    let message = '';
    try {
      configFromEnv({} as NodeJS.ProcessEnv);
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }

    expect(message).toContain('OUTREACHGRAPH_API_URL');
    expect(message).toContain('OUTREACHGRAPH_API_TOKEN');
    expect(message).toContain('OUTREACHGRAPH_WORKSPACE_ID');
    expect(message).toContain('OUTREACHGRAPH_ORGANIZATION_ID');
  });

  test('a workspace key needs no workspace or organization id', () => {
    const config = configFromEnv({
      OUTREACHGRAPH_API_URL: 'https://outreachgraph.com',
      OUTREACHGRAPH_API_TOKEN: 'og_live_abcdefghijklmnop',
    } as NodeJS.ProcessEnv);
    expect(config.workspaceId).toBeUndefined();
    expect(config.organizationId).toBeUndefined();
  });

  test('trims a trailing slash off the base url', () => {
    const config = configFromEnv({
      OUTREACHGRAPH_API_URL: 'https://api.test/',
      OUTREACHGRAPH_API_TOKEN: 't',
      OUTREACHGRAPH_WORKSPACE_ID: 'wsp_1',
      OUTREACHGRAPH_ORGANIZATION_ID: 'org_1',
    } as NodeJS.ProcessEnv);

    expect(config.baseUrl).toBe('https://api.test');
  });
});

describe('createClient', () => {
  test('sends the token and the workspace scope', async () => {
    const { fetchImpl, calls } = recorder(ok());
    await createClient(CONFIG, fetchImpl).get('/people');

    expect(calls[0]?.url).toBe('https://api.test/api/v1/people');
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer tok_secret');
    expect(calls[0]?.headers.get('x-workspace-id')).toBe('wsp_1');
    expect(calls[0]?.headers.get('x-organization-id')).toBe('org_1');
  });

  test('turns an API error body into a typed error', async () => {
    const { fetchImpl } = recorder(denied());

    try {
      await createClient(CONFIG, fetchImpl).post('/recommendations/rec_1/approve', {});
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe('policy_denied');
    }
  });

  test('drops undefined query parameters rather than sending "undefined"', async () => {
    const { fetchImpl, calls } = recorder(ok());
    await createClient(CONFIG, fetchImpl).get('/people', { campaignId: undefined, limit: '10' });

    expect(calls[0]?.url).toBe('https://api.test/api/v1/people?limit=10');
  });
});

describe('tools', () => {
  test('every tool has a unique name and a schema', () => {
    const names = TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);

    for (const tool of TOOLS) {
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.inputSchema.type).toBe('object');
    }
  });

  test('every mutation leaves as an HTTP call', async () => {
    // The load-bearing property. This process holds no database handle, so
    // there is no faster path a persuasive caller can be pointed at.
    for (const tool of TOOLS.filter((t) => !t.readOnly)) {
      const { fetchImpl, calls } = recorder(ok());
      const client = createClient(CONFIG, fetchImpl);

      await tool
        .run(client, {
          input: 'https://example.com',
          status: 'paused',
          recommendationId: 'rec_1',
          personId: 'per_1',
          gridId: 'grd_1',
          network: 'linkedin',
          url: 'https://example.com',
          name: 'grid',
          questions: ['q'],
          personIds: ['per_1'],
          text: 'Thanks, Thursday works.',
          account: 'acme.bsky.social',
          domains: ['example.com'],
          keyword: 'senior software engineer (remote)',
          urls: ['https://apply.workable.com/raydar/j/C39C58F585/'],
          jobPostId: 'jbp_1',
          contactId: 'jpc_1',
          campaignId: 'cmp_1',
          leads: [{ email: 'ada@acme.dev' }],
          offeringId: 'off_1',
          outcome: 'done',
          enabled: true,
          id: 'lmn_1',
          workflowId: 'wfl_1',
          runId: 'wfr_1',
          instruction: 'make it 100 a day',
          prompt: 'Find SaaS startups hiring engineers.',
          code: 'OG-AAAA-BBBB-CCCC-DDDD',
          webhookId: 'whk_1',
          referenceId: 'crf_1',
          followId: 'cfl_1',
          handle: 'rival.bsky.social',
          cardId: 'itp_1',
          note: 'We both work on agent payments.',
          requestId: 'itr_1',
          response: 'accept',
          dealId: 'dea_1',
          reminderId: 'rem_1',
          bookingId: 'bkg_1',
          title: 'Follow up',
          body: 'Call notes',
          dueAt: '2026-12-01T17:00:00.000Z',
        })
        .catch(() => undefined);

      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0]?.url.startsWith('https://api.test/api/v1')).toBe(true);
    }
  });

  test('suppress sends the key the API matches on', async () => {
    // It used to send a personId, which the API refused: nobody was suppressed.
    const { fetchImpl, calls } = recorder(ok());
    await toolByName('suppress')!.run(createClient(CONFIG, fetchImpl), { personId: 'per_1' });
    expect(calls[0]?.body).toEqual({ matchKeys: ['person:per_1'], reason: 'do_not_contact' });
  });

  test('lists leave the long fields to the tool that reads one', async () => {
    const body = {
      campaigns: [
        { id: 'c1', name: 'Alpha', status: 'active', brief: 'long' },
        { id: 'c2', name: 'Beta', status: 'paused', brief: 'long' },
      ],
      workflows: [{ id: 'w1', name: 'W', plan: [], definition: {}, settings: {} }],
    };
    const client = createClient(CONFIG, recorder(ok(body)).fetchImpl);
    expect(await toolByName('list_campaigns')!.run(client, { limit: 1 })).toEqual({
      total: 2,
      campaigns: [{ id: 'c1', name: 'Alpha', status: 'active' }],
    });
    expect(await toolByName('list_campaigns')!.run(client, { q: 'bet' })).toMatchObject({
      total: 1,
    });
    expect(await toolByName('list_workflows')!.run(client, {})).toMatchObject({
      workflows: [{ id: 'w1', name: 'W' }],
    });
    expect(JSON.stringify(await toolByName('list_workflows')!.run(client, {}))).not.toContain(
      'plan',
    );
  });

  test('an id stays one path segment', async () => {
    const { fetchImpl, calls } = recorder(ok());
    const client = createClient(CONFIG, fetchImpl);
    const approve = toolByName('approve')!;
    await approve.run(client, { recommendationId: 'approve-all?x=' });
    expect(calls[0]?.url).toBe(
      'https://api.test/api/v1/recommendations/approve-all%3Fx%3D/approve',
    );
    await expect(runTool(approve, client, { recommendationId: '..' })).rejects.toThrow('not an id');
  });

  test('update_openprofile sends the overlay as a PUT and refuses an empty one', async () => {
    const { fetchImpl, calls } = recorder(ok());
    const client = createClient(CONFIG, fetchImpl);
    const tool = toolByName('update_openprofile')!;
    await runTool(tool, client, {
      personId: 'per_1',
      sections: { guest: '- **Available**: yes' },
      public: true,
    });
    expect(calls[0]?.url).toBe('https://api.test/api/v1/people/per_1/openprofile');
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.body).toEqual({ sections: { guest: '- **Available**: yes' }, public: true });
    // An empty overlay still goes to the server, which is where it is refused.
    await runTool(tool, client, { personId: 'per_1' });
    expect(calls[1]?.body).toEqual({});
  });

  test('add_webhook posts the endpoint; list_webhooks only reads', async () => {
    const { fetchImpl, calls } = recorder(ok());
    const client = createClient(CONFIG, fetchImpl);

    await runTool(toolByName('add_webhook')!, client, {
      url: 'https://hooks.example.com/in',
      kind: 'slack',
      events: ['reply.received'],
    });
    expect(calls[0]?.url).toBe('https://api.test/api/v1/webhooks');
    expect(calls[0]?.body).toEqual({
      url: 'https://hooks.example.com/in',
      kind: 'slack',
      events: ['reply.received'],
    });

    expect(toolByName('list_webhooks')?.readOnly).toBe(true);
    await runTool(toolByName('list_webhooks')!, client, {});
    expect(calls[1]?.method).toBe('GET');
  });

  test('start_product_campaigns posts the sites; batch_status only reads', async () => {
    const { fetchImpl, calls } = recorder(ok());
    const client = createClient(CONFIG, fetchImpl);

    await runTool(toolByName('start_product_campaigns')!, client, {
      domains: ['ugig.net', '', 'nichedb.dev'],
    });
    expect(calls[0]?.url).toBe('https://api.test/api/v1/campaigns/bulk');
    expect(calls[0]?.body).toEqual({ domains: ['ugig.net', 'nichedb.dev'], autopilot: false });

    expect(toolByName('batch_status')?.readOnly).toBe(true);
    await runTool(toolByName('batch_status')!, client, { batchId: 'job_1' });
    expect(calls[1]?.url).toBe('https://api.test/api/v1/batches/job_1');
  });

  test('there is no tool that posts to a network directly', () => {
    // A tool named "post_to_linkedin" would be a way around the policy engine
    // whatever its implementation did today.
    for (const tool of TOOLS) {
      expect(tool.name).not.toContain('linkedin');
      expect(tool.name).not.toContain('dm');
    }
  });

  test('create_cadence sends step conditions through untouched, for the server to judge', async () => {
    const { fetchImpl, calls } = recorder(ok({ cadenceId: 'cad_1' }));
    const steps = [
      { network: 'linkedin', action: 'connect', waitForAcceptanceHours: 168 },
      { network: 'linkedin', action: 'send_dm', condition: 'if_connected' },
      { network: 'email', action: 'send_email', condition: 'if_not_connected' },
    ];

    await runTool(toolByName('create_cadence')!, createClient(CONFIG, fetchImpl), {
      name: 'Invite then DM or email',
      steps,
    });

    expect(calls[0]?.url).toBe('https://api.test/api/v1/cadences');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toEqual({ name: 'Invite then DM or email', steps });
  });

  test('share_link is what the manual networks route through', async () => {
    const { fetchImpl, calls } = recorder(ok({ shareUrl: 'https://linkedin.com/…' }));
    const tool = toolByName('share_link')!;

    await tool.run(createClient(CONFIG, fetchImpl), {
      recommendationId: 'rec_1',
      network: 'linkedin',
    });

    expect(calls[0]?.url).toContain('/recommendations/rec_1/share');
    expect(calls[0]?.body).toEqual({ network: 'linkedin' });
  });

  test('a required argument is refused rather than defaulted', async () => {
    const { fetchImpl, calls } = recorder(ok());
    const tool = toolByName('get_signals')!;

    // Through `runTool`, because validation happens before the first await and
    // would otherwise throw synchronously out of a promise-typed arrow.
    expect(runTool(tool, createClient(CONFIG, fetchImpl), {})).rejects.toThrow(
      'personId is required',
    );
    expect(calls).toHaveLength(0);
  });
});

describe('describe', () => {
  test('presents a policy refusal as final, and points somewhere useful', async () => {
    const { fetchImpl } = recorder(denied());

    let message = '';
    try {
      await createClient(CONFIG, fetchImpl).post('/recommendations/rec_1/approve', {});
    } catch (error) {
      message = describeError(error);
    }

    // An agent that reads "failed" retries. An agent that reads this does
    // something different, which is the entire point.
    expect(message).toContain('deterministic');
    expect(message).toContain('share_link');
    expect(message).toContain('capability_mode');
  });

  test('says which credential is wrong on a 401', () => {
    const message = describeError(new ApiError(401, 'unauthorized', 'no session'));

    expect(message).toContain('token');
  });

  test('passes an ordinary error through', () => {
    expect(describeError(new Error('boom'))).toBe('boom');
  });
});

describe('inbox tools', () => {
  test('list_inbox and get_thread only read', async () => {
    const { fetchImpl, calls } = recorder(ok({ conversations: [] }));
    const client = createClient(CONFIG, fetchImpl);

    await runTool(toolByName('list_inbox')!, client, { filter: 'need_reply', label: 'question' });
    await runTool(toolByName('get_thread')!, client, { personId: 'per_1' });

    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET']);
    expect(calls[0]?.url).toContain('/inbox?filter=need_reply&label=question');
    expect(calls[1]?.url).toBe('https://api.test/api/v1/inbox/per_1');
  });

  test('reply_to_thread goes through the API reply route, and needs words', async () => {
    const { fetchImpl, calls } = recorder(ok({ sent: true }));
    const client = createClient(CONFIG, fetchImpl);
    const tool = toolByName('reply_to_thread')!;

    await runTool(tool, client, { personId: 'per_1', text: 'Thursday?' });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('https://api.test/api/v1/inbox/per_1/reply');
    expect(calls[0]?.body).toEqual({ text: 'Thursday?' });

    expect(runTool(tool, client, { personId: 'per_1' })).rejects.toThrow('text is required');
  });
});

describe('lead tools', () => {
  test('add_leads_to_campaign appends through the AutoGTM route', async () => {
    const { fetchImpl, calls } = recorder(ok({ added: 1, report: [] }));
    const client = createClient(CONFIG, fetchImpl);

    await runTool(toolByName('add_leads_to_campaign')!, client, {
      campaignId: 'cmp_1',
      csv: 'email\nada@acme.dev\n',
      consentSource: 'signups',
    });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('https://api.test/api/v1/autogtm/campaigns/cmp_1/leads');
    expect(calls[0]?.body).toEqual({
      csv: 'email\nada@acme.dev\n',
      consent_source: 'signups',
      allow_flagged: false,
    });
  });

  test('workflow tools use the same /workflows routes as the web app and og', async () => {
    const { fetchImpl, calls } = recorder(ok({ workflow: { id: 'wfl_1' } }));
    const client = createClient(CONFIG, fetchImpl);

    await runTool(toolByName('create_workflow')!, client, {
      templateId: 'engineering-contract-acquisition',
    });
    await runTool(toolByName('dry_run_workflow')!, client, { workflowId: 'wfl_1' });
    await runTool(toolByName('run_workflow')!, client, { workflowId: 'wfl_1' });
    await runTool(toolByName('list_workflow_runs')!, client, {
      workflowId: 'wfl_1',
      runId: 'wfr_1',
    });
    await runTool(toolByName('pause_workflow')!, client, { workflowId: 'wfl_1' });

    expect(calls.map((c) => `${c.method} ${c.url.replace('https://api.test/api/v1', '')}`)).toEqual(
      [
        'POST /workflows',
        'POST /workflows/wfl_1/dry-run',
        'POST /workflows/wfl_1/run',
        'GET /workflows/wfl_1/runs/wfr_1',
        'POST /workflows/wfl_1/pause',
      ],
    );
    expect(toolByName('dry_run_workflow')!.readOnly).toBe(true);
    expect(toolByName('run_workflow')!.readOnly).toBe(false);
  });

  test('screening tools read the held list and override one lead', async () => {
    const { fetchImpl, calls } = recorder(ok({ held: 0, leads: [] }));
    const client = createClient(CONFIG, fetchImpl);

    await runTool(toolByName('list_screened_leads')!, client, { campaignId: 'cmp_1' });
    await runTool(toolByName('allow_screened_lead')!, client, { personId: 'per_1', allow: true });
    await runTool(toolByName('get_import_report')!, client, { taskId: 'cim_1' });

    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'GET']);
    expect(calls[0]?.url).toBe('https://api.test/api/v1/autogtm/campaigns/cmp_1/screened');
    expect(calls[1]?.body).toEqual({ allow: true });
    expect(calls[2]?.url).toBe('https://api.test/api/v1/autogtm/campaigns/import/cim_1/report');
  });

  test('enrich_campaign_leads starts a run and reads the status back', async () => {
    const { fetchImpl, calls } = recorder(ok({ running: true }));
    const client = createClient(CONFIG, fetchImpl);

    await runTool(toolByName('enrich_campaign_leads')!, client, {
      campaignId: 'cmp_1',
      maxSearches: 20,
    });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://api.test/api/v1/autogtm/campaigns/cmp_1/enrich',
      'GET https://api.test/api/v1/autogtm/campaigns/cmp_1/enrichment',
    ]);
    expect(calls[0]?.body).toEqual({ max_searches: 20 });
  });
});

describe('content radar', () => {
  test('configure_content_radar puts only the settings it was given', async () => {
    const { fetchImpl, calls } = recorder(ok({ radar: {} }));
    const client = createClient(CONFIG, fetchImpl);
    await runTool(toolByName('configure_content_radar')!, client, {
      offeringId: 'off_1',
      terms: ['habit tracker'],
      autoDraft: false,
    });
    expect(calls[0]!.url).toBe('https://api.test/api/v1/content-radar/radars/off_1');
    expect(calls[0]!.body).toEqual({ terms: ['habit tracker'], autoDraft: false });
  });

  test('create_from_reference posts formats to the reference', async () => {
    const { fetchImpl, calls } = recorder(ok({ posts: 0, assets: [] }));
    const client = createClient(CONFIG, fetchImpl);
    await runTool(toolByName('create_from_reference')!, client, {
      referenceId: 'crf_1',
      formats: ['storyboard'],
    });
    expect(calls[0]!.url).toBe('https://api.test/api/v1/content-radar/references/crf_1/create');
    expect(calls[0]!.body).toEqual({ formats: ['storyboard'] });
  });
});

describe('posts from a link', () => {
  test('draft_posts_from_link calls the API and nothing else', async () => {
    const { fetchImpl, calls } = recorder(ok({ posts: [] }));
    const client = createClient(CONFIG, fetchImpl);
    await runTool(toolByName('draft_posts_from_link')!, client, {
      url: 'https://blog.example.com/fast',
      networks: ['linkedin', 'reddit'],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.test/api/v1/link-posts');
    expect(calls[0]!.body).toEqual({
      url: 'https://blog.example.com/fast',
      networks: ['linkedin', 'reddit'],
    });
  });

  test('mark_link_post routes skipped and done', async () => {
    const { fetchImpl, calls } = recorder(ok({ post: {} }));
    const client = createClient(CONFIG, fetchImpl);
    const tool = toolByName('mark_link_post')!;
    await runTool(tool, client, { id: 'lpo_1', outcome: 'skipped' });
    await runTool(tool, client, { id: 'lpo_1', outcome: 'done', postedUrl: 'https://x.com/1' });
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.test/api/v1/link-posts/lpo_1/skip',
      'https://api.test/api/v1/link-posts/lpo_1/done',
    ]);
    expect(toolByName('list_link_posts')?.readOnly).toBe(true);
  });
});
