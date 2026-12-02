# Buyer leads

People in public communities who look ready to buy what a brand sells: a quoted
excerpt, a link, an intent score with its reason, a reply drafted on request,
and a daily digest email. The same job as Needle's "Auto Search" lead digest,
inside OutreachGraph.

**Nothing is ever posted for you.** Replies are drafts. A human reads the
thread, edits the reply and posts it under their own name, then marks the lead
replied. There is no route, CLI verb or MCP tool that posts to a community.

## How it works

1. **Monitor.** One per brand or product: keywords, subreddits, sources
   (`reddit`, `hackernews`, `bluesky`, `w3bs`, `web`), an intent floor (default 60) and a
   schedule (default every 6 hours, never more often than hourly). A name, a
   URL or a product id is enough: the model suggests keywords (category,
   problems, competitors) and subreddits.
2. **Scan.** The worker scans due monitors one at a time, beside the tick.
   - Reddit blocks servers, so subreddits are read from the
     [Arctic Shift](https://arctic-shift.photon-reddit.com) archive: newest
     posts, up to five pages of 100 per subreddit back to the last scan, paced
     2.5 s apart (it answers 422 to anything faster). Its full-text search times
     out on busy subreddits, so it is not used. No subreddits: no Reddit.
   - Hacker News through Algolia `search_by_date`, one quoted request per
     keyword, 1 s apart.
   - Bluesky through `api.bsky.app` (`public.api.bsky.app` answers
     `searchPosts` with 403 to anonymous callers).
   - W3BS Social (`w3bs`): social.w3bs.org is a Bluesky PDS, so its posts are
     searched in the same AppView and kept by handle (`*.social.w3bs.org`).
     They are Bluesky posts (source `bluesky`, one lead per `at://` URI) linked
     to the social.w3bs.org web client. Its own search needs a signed-in account.
   - The web (`web`): Google through ValueSERP, once a day per monitor (it is
     paid per query), past day or past week. One query per site, because
     ValueSERP ignores `site:a OR site:b`: reddit.com (all of it, not only the
     listed subreddits), stackexchange.com, serverfault.com, quora.com,
     indiehackers.com and linkedin.com (public posts only: `/posts/`,
     `/feed/update/`, `/pulse/`; read-only, a reply is a hand-off), keywords
     OR-ed five to a query, so a dozen keywords is about eighteen searches a
     day. A result counts only when its host is the site asked for, since a
     search that ignores `site:` answers with the open web. Reddit hits are
     filled in from Arctic Shift by post id; forum and LinkedIn hits keep
     Google's title and snippet (LinkedIn leads carry the author's vanity name). Off without
     `VALUESERP_API_KEY`.
   - A post must contain a keyword as whole words; `exclude` words drop it.
3. **Score.** The model classifies each post rather than picking a number
   (asked for a number, it anchored on the floor):
   - `kind`: `seeking` 88, `problem` 72, `discussion` 35, `promo` 5 (vendors,
     ads, courses, launches, job and hiring threads), `offtopic` 0;
   - `fit` of the brand: `high` x1, `medium` x0.85, `low` x0.5;
   - a one-line reason.

   Up to 60 posts per scan, 10 per call, best wording first within each source
   with sources taking turns. A post waits at 45 (below the floor) until judged,
   and every scan judges the last 7 days' backlog first. With no model at all
   the wording classifier scores, and only a request for recommendations clears
   60 (`judged: false`). Every matched post is stored once (`community_leads`,
   unique per monitor, source and post id), lead or not, so nothing is scored
   twice.

4. **Reply.** `Draft AI reply` writes 40-120 words: answer the question first,
   disclose the affiliation, name the product at most once. On Bluesky and
   W3BS Social the reply must fit in 300 graphemes, link included: the model is
   told so, an over-long draft gets one rewrite, and anything still over is cut
   at a sentence with the link kept. The reply box shows `used/300`.
5. **Alert.** At the end of every scan, each new lead at or over the floor
   (judged, when a model is configured) from the last 3 days goes out once as a
   `lead.found` webhook event: a Slack incoming webhook gets one line (brand,
   where, intent, title, link), a generic endpoint (Zapier, Make, n8n) gets the
   lead as JSON (`leadId`, `monitor`, `source`, `container`, `url`, `title`,
   `excerpt`, `author`, `intent`, `reason`, `painPhrase`, `postedAt`). At most
   25 per scan; `community_leads.alerted_at` (migration 0091) is the once, and
   leads are marked whether or not anything is listening, so connecting Slack
   later does not replay the backlog. Subscribe in Settings, Webhooks.
   With `instantEmail` on (the default for new monitors, migration 0092; off for
   monitors that existed before), the same leads also go to the notify address
   in one email per scan ("New buyer leads for X: reply while it is fresh"),
   and are marked digested so the daily digest does not repeat them. A failed
   send leaves them for the digest. Manual "Scan now" sends no email.
6. **Digest.** Once per UTC day after the workspace's digest hour
   (`workspace_settings.digest_hour_utc`, default 13), to the notify address,
   only when there are new leads over the floor from the last 3 days. Each lead
   is sent once (`digested_at`). Claimed through `notifications`
   (`community_leads_digest`), so overlapping ticks cannot send two.

## Pain phrases

Keywords ("siem", a competitor's name) find people talking about the
category. Pain phrases find the person the problem just hit, who already
wants a fix: "can't find communities", "nobody sees my posts", "no one
replies to my cold emails". A monitor keeps up to 15 of them in
`painPhrases`, drafted by the model when the monitor is created (or with
`og buyers phrases <id> --generate`, which merges and never removes) and
edited by a person. Category words (saas, startup, platform, software,
solution) and the brand's own name are refused.

- **Searched first:** the source search terms are the pain phrases, then the
  keywords.
- **Matched loosely:** the literal phrase, or every content word of it in order
  inside one sentence, a few words apart ("I can't seem to find any active
  communities"). Never across sentences.
- **Scored as a problem post:** a match waits at 72 (`problem`) instead of the
  wording guess, and the model's score gets `+10` unless the model ruled it out
  (0).
- **Listed first:** `GET /buyer-leads` orders pain matches before keyword
  matches, then newest. Each lead carries `painPhrase`.

## Surfaces

- Web: `/buyer-leads` (linked from Products, each product page, Signals and
  Settings). `?lead=<id>` focuses one lead, which is where the digest links.
- API: `/api/v1/buyer-leads`
  - `GET /` leads (`status`, `monitor`, `minIntent`, `limit`) and monitors
  - `GET|POST /monitors`, `GET|PATCH|DELETE /monitors/:id`
  - `POST /monitors/:id/scan`
  - `POST /monitors/:id/phrases` (the model drafts pain phrases and merges them in);
    `PATCH /monitors/:id` with `painPhrases` replaces them
  - `GET|PATCH /:id` (status `new|replied|dismissed`, `replyDraft`)
  - `POST /:id/draft`
- CLI: `og buyers list|show|draft|replied|dismiss|reopen|monitors|phrases|add|set|scan|rm`
  (`--phrases a,b` on add/set, `og buyers phrases <id> --generate|--set|--add`)
  (`og leads` is the CSV lead import).
- MCP: `list_buyer_leads`, `create_buyer_lead_monitor`,
  `update_buyer_lead_monitor` (`painPhrases`), `generate_buyer_lead_pain_phrases`,
  `scan_buyer_lead_monitor`,
  `draft_buyer_lead_reply`, `update_buyer_lead`.

Tables: `lead_monitors`, `community_leads` (migration 0059; 0060 and 0061 re-queued
rows scored by the earlier rules).
`lead_monitors.pain_phrases_json` and `community_leads.pain_phrase` from migration 0080.

## Public preview, link rules and reply attribution (0.34.0)

Modelled on what ReplyHey sells (find, draft, send, measure), on the engine above.

- **Public preview:** `/find-buyers` (keyless, linked from the landing page hero).
  `POST /api/v1/public/buyers/preview {"url": "acme.dev"}` reads the site's title
  and description, asks the model for keywords and subreddits, reads the last 14
  days of the Reddit archive (one page per subreddit, at most 6), Hacker News and
  Bluesky, judges at most 30 matches and returns up to 12 at fit 50+. Stores
  nothing; never runs the paid web search. 5 previews per address per hour, 60
  overall, cached a day per host. Every fetch hop must resolve to a public address.
- **Landing page strip:** `GET /api/v1/public/buyers/recent` returns the
  strongest judged posts (intent 75+, last 21 days): where, title, link, fit.
  Never the product, workspace or author.
- **Community link rules:** `linkPolicyFor(source, container)` in
  `packages/ai`. Subreddits whose rules ban self-promotion (r/startups,
  r/entrepreneur, r/sysadmin, r/smallbusiness, ...) get drafts with no link at
  all; any URL the model adds anyway is stripped. Each lead carries `linkPolicy`.
- **Reply attribution:** every product link in a drafted reply gets
  `og_ref=og.<lead id>` (plus UTM where the network has room; Bluesky gets the
  ref only and is refitted under 300). The pixel
  `<script async src="https://outreachgraph.com/api/v1/public/buyers/px.js">`
  keeps the ref in localStorage and reports `visit`; `og('signup')` and
  `og('purchase', 49)` report the rest. One count per visitor per event per
  lead (`lead_conversions`, migration 0094). Leads carry `conversions`;
  `GET /api/v1/buyer-leads/attribution` returns the 30-day summary and the snippet.
- CLI: `og buyers preview <website>`, `og buyers attribution`.
  MCP: `preview_buyer_conversations`, `buyer_reply_attribution`.

## Autopilot (0.35.0)

Nothing in buyer leads waits on a person except posting the reply:

- Every product with a URL (not a placeholder) gets a monitor on the server tick,
  keywords, subreddits and pain phrases suggested by the model (c0mpute first).
- A monitor whose keywords cannot match (4+ word phrases) or whose last scan read
  nothing is retuned by the model, at most weekly (`lead_monitors.tuned_at`, migration 0095).
- Every fresh lead over its floor (last 3 days) gets a reply drafted, link-tagged
  and link-rule checked, so the digest and the board show replies ready to post.
- The public preview time-boxes every stage (page 8s, suggest 20s, sources 25s,
  judge 30s); a batch the model does not answer in time keeps its wording score.
