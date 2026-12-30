# ChatGPT and Claude

OutreachGraph is a remote MCP server at `https://outreachgraph.com/mcp`. Connect
it once and run campaigns, approve messages, answer replies and track deals from
a chat. Sign-in is OAuth with your existing account; there is no key to paste.

## Connect

**Claude** (claude.ai or the apps): Settings, Connectors, Add custom connector,
paste `https://outreachgraph.com/mcp`, then Connect and Allow.

**ChatGPT**: turn on developer mode in the app or connector settings, create a
connector with the same address and OAuth as the authentication, then sign in and
Allow.

**Claude Code**: `claude mcp add --transport http outreachgraph https://outreachgraph.com/mcp`,
then `/mcp` to sign in.

The approval page shows the app's name, the site you go back to, your workspace
and what is allowed. The app picks its own name, so check the site. A connection
is for one workspace: the one selected when you allowed it. To use another,
switch workspace in the web app and connect again.

See and end connections in Settings, ChatGPT and Claude
(`/api/v1/oauth/connections`). Resetting your password ends all of them.

## What it can do

|           | Reads                                                   | Changes                                                                   |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------- |
| Campaigns | products, campaigns, results, workflows and their runs  | start, pause and resume campaigns; edit, publish, run and pause workflows |
| Prospects | prospects, signals, buyer leads, list health, screening | add a site or a list, enrich, watch communities for buyers                |
| Outreach  | the approval queue, plans, mailboxes, policy            | draft, approve or skip one card; write a draft plan; suppress a person    |
| Replies   | the inbox and each thread                               | reply, set a follow-up                                                    |
| Sales     | pipeline, deals, reminders, bookings, overdue customers | save deals, log notes, set reminders, cancel a call                       |

Try: "Which campaigns got replies this week? Show me the threads that need an
answer."

ChatGPT asks you to confirm every tool that is not marked read-only. Sending is
marked as something that cannot be undone.

## What it cannot do

Each call runs the same API the web app uses, as you, so your role, plan limits,
suppression and unsubscribe lists, sending caps and the policy engine all apply.
A connected app is also refused some things you can do yourself in the web app:

- Turn on autopilot, or publish, resume or start anything that sends without
  approval. A workflow you already run on autopilot can be run again and paused.
- Raise a campaign's sending limits, or change how replies are answered automatically.
- Send to leads that screening is holding back.
- Approve in bulk. One card at a time.
- Read or create API keys, mailbox credentials and webhooks.

Its token works only at `/mcp`. `/api/v1` does not accept it.

## For developers

- Tools are defined once, in `apps/mcp/src/tools.ts`. `apps/mcp/src/hosted.ts`
  lists the ones served at `/mcp`; a new tool is not hosted until it is added.
- `apps/api/src/mcp-server.ts` has the endpoint and the pages, and
  `apps/api/src/mcp-oauth.ts` the OAuth rules. Tables are in migration `0101`.
- OAuth 2.1: PKCE S256, public clients, open registration limited to ChatGPT,
  Claude and loopback redirects, tokens bound to the `resource`, one-hour access
  tokens and rotating 60-day refresh tokens. Scopes: `outreach:read` and
  `outreach:write`. Discovery starts at
  `/.well-known/oauth-protected-resource/mcp`.
