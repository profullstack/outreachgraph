import { createHash } from 'node:crypto';

// Same palette and typography as the web login. Keep the style self-contained
// and pin it by hash so the approval page doesn't need scripts or unsafe-inline.
const style = `
:root {
  color-scheme: light dark;
  --bg: #fff; --raised: #f6f7f9; --border: #e3e6ea;
  --ink: #0b0f17; --muted: #5b6472; --accent: #245dd7;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0b0f17; --raised: #141a24; --border: #232b38;
    --ink: #e9edf3; --muted: #97a1b0; --accent: #6ea0ff;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; min-height: 100vh; display: grid; place-items: center;
  padding: 24px; background: var(--bg); color: var(--ink);
  font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif;
}
main { width: 100%; max-width: 460px; border: 1px solid var(--border); border-radius: 16px; padding: 32px; }
.brand { display: flex; align-items: center; gap: 9px; font-weight: 750; font-size: 21px; letter-spacing: -.035em; }
.brand img { width: 36px; height: 36px; }
h1 { margin: 24px 0 8px; font-size: 25px; line-height: 1.25; letter-spacing: -.025em; }
p { margin: 0 0 16px; color: var(--muted); }
.scope { padding: 16px; background: var(--raised); border: 1px solid var(--border); border-radius: 12px; margin: 20px 0; }
.scope strong { display: block; overflow-wrap: anywhere; }
.scope ul { margin: 8px 0 0; padding-left: 20px; color: var(--muted); }
.scope p { margin: 8px 0 0; font-size: 14px; }
label { display: block; font-size: 14px; font-weight: 600; margin: 0 0 6px; }
input, button { font: inherit; min-height: 48px; border-radius: 10px; }
input {
  width: 100%; padding: 12px; border: 1px solid var(--border); background: var(--raised);
  color: var(--ink); font-family: ui-monospace, Menlo, monospace; font-size: 20px; letter-spacing: .08em;
}
.actions { display: flex; gap: 10px; margin-top: 18px; }
button { flex: 1; font-weight: 650; padding: 12px; border: 1px solid var(--border); cursor: pointer; color: var(--ink); background: var(--bg); }
.approve { background: #245dd7; border-color: #245dd7; color: white; }
button:hover { filter: brightness(.94); }
input:focus-visible, button:focus-visible, a:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
code { font-family: ui-monospace, Menlo, monospace; font-size: 14px; overflow-wrap: anywhere; }
h2 { margin: 24px 0 8px; font-size: 17px; }
ol { margin: 0 0 16px; padding-left: 20px; color: var(--muted); }
a { color: var(--accent); text-underline-offset: 3px; }
@media (max-width: 480px) { body { padding: 20px; } main { border: 0; padding: 8px; } }
`;
const styleHash = createHash('sha256').update(style).digest('base64');

export const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function devicePage(message: string, status: 200 | 400 | 403 = 200, workspace?: string) {
  const title =
    workspace !== undefined
      ? 'Authorize this device'
      : status === 200
        ? 'Device authorization'
        : 'Authorization not completed';
  const content =
    workspace !== undefined
      ? `<section class="scope" aria-label="Permissions"><strong>${escapeHtml(workspace)}</strong><ul><li>Read products and campaigns</li><li>Create draft outreach</li></ul><p>Access expires in one hour. It cannot send messages, enable autopilot, or manage credentials.</p></section>
      <form method="post" action="/api/v1/cli/device/approve">
        <label for="code">Device code</label>
        <input id="code" name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="12" placeholder="ABCDE-FGHIJ">
        <div class="actions"><button type="submit" class="approve" name="decision" value="approve">Approve</button><button type="submit" name="decision" value="deny">Deny</button></div>
      </form>`
      : status !== 200
        ? '<a href="/api/v1/cli/device/approve">Try again</a>'
        : '';
  return accountPage(title, message, content, status);
}

/** The card every signed-in approval page is drawn in. `content` is trusted HTML. */
export function accountPage(
  title: string,
  message: string,
  content: string,
  status: 200 | 400 | 403 = 200,
  head = '',
) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="same-origin">${head}<title>${title} · OutreachGraph</title><style>${style}</style></head><body><main>
      <div class="brand"><img src="/favicon.png" alt="" width="36" height="36">OutreachGraph</div>
      <h1>${title}</h1><p${status !== 200 ? ' role="alert"' : ''}>${escapeHtml(message)}</p>${content}
    </main></body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': `default-src 'none'; style-src 'sha256-${styleHash}'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        // no-referrer causes a native same-origin form POST in Chromium to
        // serialize Origin as null. Preserve origin on our own site only; the
        // approval route still requires the exact configured origin.
        'referrer-policy': 'same-origin',
      },
    },
  );
}
