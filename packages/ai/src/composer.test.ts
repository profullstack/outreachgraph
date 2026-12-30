import { describe, expect, test } from 'bun:test';
import {
  composeDraft,
  splitSubject,
  subjectProblem,
  type ComposeInput,
  paidPlanOf,
  withPaidPlan,
} from './composer';
import { sellsSiteWork } from './draft';
import { StubModel, type GenerateInput, type GenerateResult, type TextModel } from './model';

function input(overrides: Partial<ComposeInput> = {}): ComposeInput {
  return {
    action: 'reply',
    network: 'x',
    offering: {
      name: 'ExamplePay',
      category: 'developer payments infrastructure',
      valuePropositions: ['reduce payment integration time'],
      likelyPains: ['high payment fees', 'international settlement'],
      competitors: ['Stripe'],
    },
    prospect: {
      displayName: 'Jane Smith',
      firstName: 'Jane',
      title: 'VP Engineering',
      companyName: 'Acme',
      identityConfidence: 0.97,
    },
    trigger: {
      id: 'sig_1',
      summary: 'Asked for alternatives for cross-border payouts',
      evidence:
        'Does anyone have a good alternative to Stripe for cross-border payouts? ' +
        'Fees are brutal and settlement takes days.',
      sourceUrl: 'https://x.com/janesmith/status/1',
      network: 'x',
      ageDescription: '4h ago',
    },
    minIdentityConfidence: 0.85,
    ...overrides,
  };
}

const GOOD_DRAFT = 'Settlement taking days was our breaking point too on cross-border payouts.';

describe('grounding requirement (PRD §14.1)', () => {
  test('refuses to write anything without stored evidence', async () => {
    const model = new StubModel(GOOD_DRAFT);
    const result = await composeDraft(model, input({ trigger: undefined }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('no_evidence');
    // The model is never even called — there is nothing it could ground on.
    expect(model.calls).toHaveLength(0);
  });

  test('refuses when the signal has a summary but no verbatim excerpt', async () => {
    const model = new StubModel(GOOD_DRAFT);
    const result = await composeDraft(
      model,
      input({
        trigger: {
          id: 'sig_2',
          summary: 'Complained about payment fees',
          network: 'x',
          ageDescription: '2h ago',
        },
      }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('no_evidence');
  });

  test('accepts a draft built from the evidence', async () => {
    const result = await composeDraft(new StubModel(GOOD_DRAFT), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toBe(GOOD_DRAFT);
    expect(result.groundedSignalIds).toEqual(['sig_1']);
  });
});

describe('a hallucinating model is rejected, not surfaced', () => {
  test('withholds a draft that invents a product', async () => {
    // Both attempts hallucinate — the composer must give up, not degrade.
    const model = new StubModel([
      'Your cross-border payouts note — Fluxwire fixed this for us.',
      'On cross-border settlement, Fluxwire solved it.',
    ]);

    const result = await composeDraft(model, input());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('failed_checks');
    expect(result.report?.unsupported).toContain('Fluxwire');
  });

  test('retries once and accepts a corrected second attempt', async () => {
    const model = new StubModel(['Your payouts note — Fluxwire fixed this for us.', GOOD_DRAFT]);

    const result = await composeDraft(model, input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attempts).toBe(2);
    expect(result.body).toBe(GOOD_DRAFT);
  });

  test('tells the model exactly what it invented on the retry', async () => {
    const model = new StubModel(['Your payouts note — Fluxwire fixed this for us.', GOOD_DRAFT]);

    await composeDraft(model, input());

    expect(model.calls).toHaveLength(2);
    // Naming the rejected fragment works better than restating the rule.
    expect(model.calls[1]!.user).toContain('Fluxwire');
    expect(model.calls[1]!.user).toContain('rejected');
  });

  test('honours maxAttempts of 1 — no retry', async () => {
    // Mid-sentence, so the extractor sees it — a sentence-initial capital
    // carries no information and is deliberately skipped.
    const model = new StubModel(['We use Fluxwire for cross-border settlement.', GOOD_DRAFT]);
    const result = await composeDraft(model, input({ maxAttempts: 1 }));

    expect(result.ok).toBe(false);
    expect(model.calls).toHaveLength(1);
  });

  test('withholds flattery even when otherwise grounded', async () => {
    const model = new StubModel([
      'I loved your post about cross-border settlement delays.',
      'I loved your post about cross-border settlement delays.',
    ]);

    const result = await composeDraft(model, input());
    expect(result.ok).toBe(false);
  });
});

describe('prompt construction', () => {
  test('gives the model the verbatim excerpt', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(model, input());

    expect(model.calls[0]!.user).toContain('Fees are brutal');
  });

  test('puts the stable offering and voice behind the cache breakpoint', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(model, input());

    const call = model.calls[0]!;
    // The offering repeats for every prospect in a campaign, so it must sit
    // in the cached prefix, not the per-prospect half.
    expect(call.cachedPrefix).toContain('ExamplePay');
    expect(call.cachedPrefix).not.toContain('Jane Smith');
    expect(call.user).toContain('Jane Smith');
  });

  test('states the channel length limit', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(model, input({ network: 'x' }));

    expect(model.calls[0]!.system).toContain('280');
  });

  test('carries the voice profile into the cached prefix', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(
      model,
      input({
        voice: {
          style: 'technical',
          instructions: 'Reference specific error modes.',
          prohibitedClaims: ['guaranteed uptime'],
        },
      }),
    );

    const prefix = model.calls[0]!.cachedPrefix ?? '';
    expect(prefix).toContain('Reference specific error modes.');
    expect(prefix).toContain('guaranteed uptime');
  });

  test('tells the model a public reply has an audience', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(model, input({ action: 'reply' }));

    expect(model.calls[0]!.system).toContain('public reply');
  });
});

describe('model failures', () => {
  test('a refusal is not treated as a draft', async () => {
    const refusing: TextModel = {
      async generate(): Promise<GenerateResult> {
        return {
          text: '',
          model: 'stub',
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          refused: true,
        };
      },
    };

    const result = await composeDraft(refusing, input());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('model_refused');
  });

  test('an empty response is not treated as a draft', async () => {
    const result = await composeDraft(new StubModel('   '), input());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('empty');
  });
});

describe('output cleanup', () => {
  test('strips surrounding quotes the model adds despite instructions', async () => {
    const result = await composeDraft(new StubModel(`"${GOOD_DRAFT}"`), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toBe(GOOD_DRAFT);
  });

  test('strips a code fence', async () => {
    const result = await composeDraft(new StubModel(`\`\`\`\n${GOOD_DRAFT}\n\`\`\``), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toBe(GOOD_DRAFT);
  });
});

describe('identity confidence', () => {
  test('withholds a draft for a prospect below the threshold', async () => {
    const result = await composeDraft(
      new StubModel(GOOD_DRAFT),
      input({
        prospect: { displayName: 'Jane Smith', identityConfidence: 0.5 },
        minIdentityConfidence: 0.85,
      }),
    );

    expect(result.ok).toBe(false);
  });
});

describe('duplicate suppression', () => {
  test('withholds a draft identical to one already sent', async () => {
    const first = await composeDraft(new StubModel(GOOD_DRAFT), input());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await composeDraft(
      new StubModel(GOOD_DRAFT),
      input({ priorDraftHashes: [first.report.similarityHash] }),
    );

    expect(second.ok).toBe(false);
  });
});

describe('determinism of the checked surface', () => {
  test('the same model output always yields the same verdict', async () => {
    const state = input();
    const first = await composeDraft(new StubModel(GOOD_DRAFT), state);

    for (let i = 0; i < 10; i += 1) {
      const repeat = await composeDraft(new StubModel(GOOD_DRAFT), state);
      expect(repeat.ok).toBe(first.ok);
    }
  });

  test('prompts do not vary between identical calls', async () => {
    const a = new StubModel(GOOD_DRAFT);
    const b = new StubModel(GOOD_DRAFT);

    await composeDraft(a, input());
    await composeDraft(b, input());

    const stripVolatile = (call: GenerateInput) => ({ ...call });
    expect(stripVolatile(a.calls[0]!)).toEqual(stripVolatile(b.calls[0]!));
  });
});

describe('a company inbox as the recipient', () => {
  test('is written to as the team, about what the site says', async () => {
    const model = new StubModel(
      'Shipping research supplies the same day is a lot of parcels to reconcile by hand.',
    );

    const result = await composeDraft(
      model,
      input({
        action: 'send_email',
        network: 'email',
        prospect: {
          kind: 'company_inbox',
          displayName: 'Family Shop',
          companyName: 'Family Shop',
          identityConfidence: 0.9,
        },
        trigger: {
          id: 'sig_inbox',
          summary:
            'Publishes hello@familyshop.example as the contact address on the company website.',
          evidence:
            'A family-owned store shipping research supplies the same day. ' +
            'Contact: hello@familyshop.example',
          sourceUrl: 'https://familyshop.example',
          network: 'website',
          ageDescription: 'today',
        },
      }),
    );

    expect(result.ok).toBe(true);

    // Nobody is named, so the prompt must not pretend someone is.
    const prompt = model.calls[0]!.user;
    expect(prompt).toContain('the Family Shop team');
    expect(prompt).toContain('Nobody specific is named');
    expect(prompt).toContain('Greet the team, never a first name');
    expect(prompt).not.toContain('What they did');
    expect(prompt).not.toContain('Person:');
  });

  test('a named person is still written to by name', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(model, input());

    const prompt = model.calls[0]!.user;
    expect(prompt).toContain('Write a message to Jane');
    expect(prompt).not.toContain('team');
  });
});

describe('cadence guidance', () => {
  test('reaches the prompt as a purpose, not as context', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(model, input({ guidance: 'ask who owns payouts at Acme' }));

    const prompt = model.calls[0]!.user;
    expect(prompt).toContain('The purpose of this particular message: ask who owns payouts');
    expect(prompt).toContain('it is an instruction, not a fact');

    // Guidance sits after the CONTEXT block rather than inside it.
    expect(prompt.indexOf('The purpose')).toBeGreaterThan(prompt.indexOf('Their exact words'));
  });

  test('cannot ground a claim the evidence does not support', async () => {
    // The guidance names a customer; the draft repeats it; nothing in the
    // evidence supports it. The checks must still refuse.
    const model = new StubModel(
      'Settlement taking days is why Globex moved their cross-border payouts to ExamplePay.',
    );
    const result = await composeDraft(
      model,
      input({ guidance: 'mention that Globex switched to us', maxAttempts: 0 }),
    );

    expect(result.ok).toBe(false);
  });

  test('leaves the prompt unchanged when absent', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(model, input());

    expect(model.calls[0]!.user).not.toContain('The purpose of this particular message');
  });
});

describe('email subject lines', () => {
  const email = (text: string) =>
    composeDraft(new StubModel(text), input({ action: 'send_email', network: 'email' }));

  test('an email asks for a subject; other channels do not', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(model, input({ action: 'send_email', network: 'email' }));
    expect(model.calls[0]!.system).toContain('Subject:');

    const x = new StubModel(GOOD_DRAFT);
    await composeDraft(x, input());
    expect(x.calls[0]!.system).not.toContain('Subject:');
  });

  test('the subject is split off and the body is checked without it', async () => {
    const result = await email(`Subject: cross-border payouts\n\n${GOOD_DRAFT}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.subject).toBe('cross-border payouts');
    expect(result.body).toBe(GOOD_DRAFT);
  });

  test('a subject that breaks the rules is dropped, and the draft still stands', async () => {
    const result = await email(`Subject: Quick question about Acme!\n\n${GOOD_DRAFT}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.subject).toBeUndefined();
    expect(result.body).toBe(GOOD_DRAFT);
  });

  test('no subject line at all leaves the body whole', async () => {
    const result = await email(GOOD_DRAFT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.subject).toBeUndefined();
    expect(result.body).toBe(GOOD_DRAFT);
  });

  test('splitSubject tolerates the ways models write it', () => {
    expect(splitSubject('subject: "fees on payouts"\nbody')).toEqual({
      subject: 'fees on payouts',
      body: 'body',
    });
    expect(splitSubject('**Subject:** settlement days\n\nbody').body).toBe('body');
  });

  test('subjectProblem refuses template, pitch, fake threads and invented specifics', () => {
    const grounding = {
      evidence: ['settlement takes days on cross-border payouts'],
      facts: ['Jane', 'Acme'],
      offering: ['ExamplePay'],
    };
    expect(subjectProblem('settlement taking days', grounding, 'ExamplePay')).toBeUndefined();
    expect(subjectProblem('Acme payouts', grounding, 'ExamplePay')).toBeUndefined();
    expect(subjectProblem('quick question', grounding, 'ExamplePay')).toBe('template phrase');
    expect(subjectProblem('Re: payouts at Acme', grounding, 'ExamplePay')).toBe('fake thread');
    expect(subjectProblem('ExamplePay for payouts', grounding, 'ExamplePay')).toBe('pitch');
    expect(subjectProblem('payouts', grounding, 'ExamplePay')).toBe('length');
    expect(subjectProblem('payouts at Globex', grounding, 'ExamplePay')).toBe('unsupported');
    expect(subjectProblem('PAYOUTS AT ACME', grounding, 'ExamplePay')).toBe('all caps');
  });
});

describe('the homepage audit as an optional angle', () => {
  const siteAudit = {
    url: 'https://acme.com/',
    score: 58,
    grade: 'F',
    ageDescription: '2 days ago',
    topIssues: ['Add a meta description', 'Use exactly one H1'],
  };

  test('is offered in the CONTEXT, after the trigger, as optional', async () => {
    const model = new StubModel(GOOD_DRAFT);
    const result = await composeDraft(model, input({ siteAudit }));
    expect(result.ok).toBe(true);
    const user = model.calls[0]!.user;
    expect(user).toContain(
      'Their homepage (https://acme.com/), audited by seo.rank 2 days ago: 58/100, grade F. ' +
        'Top issues: Add a meta description; Use exactly one H1',
    );
    expect(user.indexOf('Their exact words')).toBeLessThan(user.indexOf('Their homepage'));
    expect(user.indexOf('Their homepage')).toBeLessThan(user.indexOf('Write a message'));
    expect(user).toContain('otherwise leave the audit out entirely');
  });

  test('a draft citing it passes grounding', async () => {
    const body =
      'Settlement taking days was our breaking point too. Also noticed acme.com has no meta description.';
    const result = await composeDraft(new StubModel(body), input({ siteAudit }));
    expect(result.ok).toBe(true);
  });

  test('is absent when there is no audit', async () => {
    const model = new StubModel(GOOD_DRAFT);
    await composeDraft(model, input());
    expect(model.calls[0]!.user).not.toContain('seo.rank');
  });
});

describe('the paid plan in an email', () => {
  const url = 'https://example.com/pricing';
  const offering = {
    ...input().offering,
    valuePropositions: [`Paid plan: Rooms are free; a pass is $5 for 30 days. Pricing: ${url}`],
  };

  test('reads the line and the link from the value proposition', () => {
    expect(paidPlanOf(offering)).toEqual({
      line: 'Rooms are free; a pass is $5 for 30 days.',
      url,
    });
    expect(paidPlanOf({ valuePropositions: ['Fast.', 'Paid plan: no link'] })).toBeUndefined();
  });

  test('adds only what the model left out', () => {
    const email = input({ network: 'email', offering });
    expect(withPaidPlan('Hello.', email)).toBe(
      `Hello.\n\nRooms are free; a pass is $5 for 30 days. ${url}`,
    );
    expect(withPaidPlan('A pass is $5.', email)).toBe(`A pass is $5.\n\n${url}`);
    const whole = `A pass is $5: ${url}`;
    expect(withPaidPlan(whole, email)).toBe(whole);
  });

  test('stays out of social replies, no-pitch styles and products with no paid plan', () => {
    expect(withPaidPlan('Hi.', input({ network: 'bluesky', offering }))).toBe('Hi.');
    expect(
      withPaidPlan(
        'Hi.',
        input({ network: 'email', offering, voice: { style: 'helpful_no_pitch' } }),
      ),
    ).toBe('Hi.');
    expect(withPaidPlan('Hi.', input({ network: 'email' }))).toBe('Hi.');
  });
});

describe('which products are shown a homepage audit', () => {
  const product = (name: string, category: string, value: string) => ({
    name,
    category,
    value_propositions: JSON.stringify([value]),
  });

  test('only those that sell website or search work', () => {
    expect(
      sellsSiteWork(product('CrawlProof', 'Website Auditing', 'Audits for SEO and AEO.')),
    ).toBe(true);
    expect(sellsSiteWork(product('c0mpute', 'Rent compute', 'A Linux shell over SSH.'))).toBe(
      false,
    );
    expect(sellsSiteWork(product('OutreachGraph', 'Sales', 'Finds reasons to write.'))).toBe(false);
  });
});
