# Build notes, phase by phase

Detailed notes written while each phase was built: what each endpoint does, the rules behind it, and what is not built. The main guide is the [README](../README.md).


Express API, Postgres with per-client row-level security, API keys, a Redis job queue and a model router that logs the cost of every call.

## Run
1. Copy `.env.example` to `.env` and fill it in (Postgres and Redis must be running).
2. `npm install && npm run migrate`
3. `npm start` (API) and `npm run worker` (jobs) in two terminals.
4. `npm test` runs the phase 1 gate.

## Use
- `POST /v1/workspaces` with header `x-admin-key` and `{ "name": "Client" }` creates a workspace and returns its API key once.
- Clients send `Authorization: Bearer ma_...` to `/v1/jobs`, `/v1/keys`, `/v1/usage`.
- Change which model does a job in `config/models.json`. Without provider keys, calls use a free mock.

Change the `agent_app` password in `migrations/001_init.sql` before any real deployment.

## Phase 2: business profile
- `POST /v1/profiles` with `{ "url": "https://client-site.com" }` queues a build. It crawls up to 15 pages of that one site (robots.txt respected, private network addresses refused), pulls name, address, emails, phones and social links with the page each came from, asks the `research` model for a short summary, and stores text chunks with embeddings.
- `GET /v1/profiles/:id` returns the profile; `GET /v1/profiles/:id/search?q=...` returns the closest passages (used by the chat assistant later).
- Embeddings are stored as `real[]` because pgvector wasn't available in the dev workspace. Swap to `vector` when it is.
- Known limits: social networks often block bots, so those reads are best effort; the address check resolves DNS once before fetching, so a hostile DNS server could in theory change its answer between the check and the fetch.

## Phase 3: leads
- `POST /v1/leads/discover` with `{ profileId, icp?, maxLeads?, sources: { urls[], directories[], searchQueries[] } }` queues discovery. Sources: company URLs you provide, directory/listing pages (links to other sites are taken), and web search through the Brave Search API (set `BRAVE_API_KEY`; without it the job reports that search isn't configured).
- Each candidate site is read (3 pages, robots.txt respected), then duplicates are dropped (same domain, email, phone, or a near-identical name), do-not-contact matches are marked `suppressed` (not scored, never contacted), and the rest are scored 0 to 100 against the ideal customer. `score_detail` shows each signal's weight and value.
- `GET /v1/leads?profileId=...&status=&minScore=` lists leads best first; `PATCH /v1/leads/:id` with `approved` or `rejected` lets the client rate them; `GET /v1/leads/stats?profileId=...` returns the relevance rate (approved / rated), which is the phase 3 gate measure.
- Do-not-contact: `POST /v1/dnc` (email, domain or phone) applies to that client's leads only, so one client can't block another's prospects. `POST /v1/admin/dnc` (admin key) adds a platform-wide entry that applies to everyone; phase 5's unsubscribe link will write these.
- Limits: a platform-wide entry added later does not retroactively mark leads clients already hold; the send step in phase 5 must check the list again before every send. Directory pages are read one page at a time (no automatic pagination yet).

## Phase 4: drafting and approval
- `POST /v1/drafts/generate` with `{ profileId, leadIds[] | top, minScore?, channel: email|dm, tone?, instruction? }` queues drafts. Leads that are suppressed, rejected, already have a pending draft, or (for email) have no address are skipped, with the reason in the job result.
- The writer gets numbered facts (client facts and lead facts, each with its source page) and may use only those. Its claims are tied to fact ids; claims citing facts it was never given are dropped. With no model key, or an unusable reply, a plain template is used (`generator: "template"`).
- Checks run on every draft and again after every edit. Blocking flags stop approval: a number not found in any fact, spam or promise words, a link or contact detail not from the client's own profile (this also catches instructions injected from a lead's website), a link in a DM, missing sender name, over-length, no email subject. Sentences no claim covers show as a warning.
- Queue: `GET /v1/drafts?profileId=...` (best leads first; each claim lists its source pages), `PATCH /v1/drafts/:id` to edit, `POST /v1/drafts/:id/approve`, `/reject`, `/regenerate`. Approval re-checks the do-not-contact list and the lead's status.
- `GET /v1/drafts/stats?profileId=...` gives `approvedUneditedRate`, the share of decided drafts approved with no edits. That is the phase 4 gate measure (target 0.5).
- Not yet: the unsubscribe footer and sending. Approved drafts wait for phase 5, which adds the footer, sends, and checks the do-not-contact list once more before every send.

## Phase 5: sending and replies
- Sending domains: `POST /v1/sending-domains` creates one per client with a platform-generated DKIM key (private half encrypted with `SECRET_KEY`). The response lists the DNS records to publish: SPF, DKIM TXT and DMARC (`p=none`). `POST /v1/sending-domains/:id/verify` checks DNS; the published DKIM key must match ours, which proves the client controls the domain. Only verified domains send.
- Warm-up: 10/day for days 0-6, 20 for 7-13, 40 for 14-20, 80 for 21-27, then the client's max (default 100). Sends happen on weekdays 8:00-17:00 in the domain's timezone, spread across the window, at most one message per domain per tick.
- Safety: a domain pauses automatically on any spam complaint, a bounce rate over 2% once 50+ are sent, or 3+ bounces before that. Do-not-contact is checked when a message is queued and again right before it sends. The same address is not mailed twice within 30 days.
- Every email carries the sender name, postal address and an unsubscribe link, plus `List-Unsubscribe` and one-click `List-Unsubscribe-Post` headers. Unsubscribing adds a platform-wide do-not-contact entry that suppresses the address for every client.
- Send: `POST /v1/send` queues approved drafts; `GET /v1/send/stats` and `GET /v1/messages` show progress. With no `SMTP_URL`, messages become `dry_run` and nothing leaves the server.
- Replies: `POST /v1/inbound/raw` takes a raw email; or set an IMAP mailbox on the domain and the poller reads it. Bounces, spam complaints and auto-replies are detected. Real replies are sorted (interested, question, not now, not interested, unsubscribe, other) by rules first, then the model for unclear ones. Unsubscribe replies add a platform-wide entry; "not interested" adds a client-only entry. `GET /v1/replies`, `PATCH /v1/replies/:id`.
- Turn on real sending: set `SMTP_URL`, `SPF_INCLUDE`, `SECRET_KEY`, `PUBLIC_URL`, and `ENABLE_SENDER=1` on the worker.
- Not yet: follow-up emails, a trained reply classifier, and live testing of SMTP, DNS and IMAP. The phase gate (200 real emails, under 2% bounces, under 0.1% complaints) needs a real domain and mail service.

## Phase 6: daily social monitoring and comments
- Accounts: `POST /v1/social/accounts` with `{ platform: instagram|facebook|x|web, role: own|watch, handle, platformUserId?, accessToken?, profileId? }`. `own` is the client's account (needs an access token, stored encrypted). `watch` is someone else's. `POST /v1/social/accounts/from-profile` adds the client's own accounts found on its website (they wait for a token); `POST /v1/social/accounts/from-leads` watches the best leads' blog or news feeds. `PATCH` pauses, sets daily limits, or replaces an expired token.
- Daily pass (hourly scheduler, each account once about every 20 hours; `POST /v1/social/run` checks now): reads new posts. On own accounts it reads comments on the 5 latest posts, sorts them (praise, question, complaint, spam, abuse, other; rules first, then the model), skips spam and abuse, and drafts replies, complaints and questions first. On watched accounts it drafts one comment per new post from the last 3 days, at most 3 a day.
- Limits: `dailyDraftCap` drafts and `dailyPostCap` posts per account per day (default 10). Replies post at most one per 5 minutes, 08:00 to 21:00 in the account's timezone, and a failed post is tried 3 times.
- Approval: `GET /v1/social/actions?status=pending`, `PATCH /v1/social/actions/:id` (edit; re-checked), `/approve`, `/reject`. Blocked text (links, numbers not in the facts, spam words, too long) cannot be approved. Questions and complaints the template can't answer are flagged "needs a real answer".
- Who posts: a reply to a comment on the client's own Instagram or Facebook post posts by itself after approval. X replies post by themselves only after you set `allowAiReplies: true` (confirming X's written approval); until then they are `manual_ready`. Comments on other accounts are always `manual_ready`: copy the text, post it yourself, then `POST /v1/social/actions/:id/mark-posted`.
- Sources: Instagram, Facebook and X use their official APIs only. Watching other Instagram accounts uses Instagram's business discovery through one of your own connected accounts (business or creator accounts only). Other Facebook pages can't be read without Meta app review, so watch their website feed (`platform: web`) instead. X reading needs `X_BEARER_TOKEN` and an X API plan that includes search.
- Switch on posting and the hourly scheduler with `ENABLE_SENDER=1` on the worker. Without it nothing is posted.
- Not tested live: the Instagram, Facebook and X calls follow those APIs' documented shapes but were tested against a local fake only. Not built: images and stories, liking, following, direct messages, and ranking which watched posts are worth a comment (a generic comment is flagged so you can edit it).

## Phase 7: website chat assistant
- Create a chat site: `POST /v1/chat/sites` with `{ name, profileId, allowedDomains: ["example.com"], greeting?, assistantName?, color?, notice? }`. The response has the install `snippet`:
  `<script src="https://YOUR-API/chat/widget.js" data-site-key="pk_..." async></script>` (set `PUBLIC_URL` so the address is right). Paste it before `</body>` on any website. For React or Next.js apps use the npm package below. Native apps: switch on `allowNoOrigin`.
- The site key is public. It only works from the allowed domains (the site itself and its subdomains), `PATCH` can pause the site, and `POST /v1/chat/sites/:id/rotate-key` kills a leaked key at once.
- Answers come only from the client's own pages (the phase 2 profile). With a model key the `chat` model writes the answer from the top matching passages; without one (or if the model is down) the assistant quotes the best-matching sentences from the site. Every answer goes through the same checks as the other channels: numbers not found on the site, links or contact details that are not the client's own, and promise or spam words are blocked and replaced with "I don't have that information". Visitor text and site text are passed as untrusted data.
- Hand-off: when the assistant has no answer, or the visitor asks for a person, a quote or a booking, the widget shows a short form (name, email or phone, message). `GET /v1/chat/leads` lists them, `PATCH /v1/chat/leads/:id` marks them contacted or closed. Leads are not emailed to the owner yet; they are in the dashboard API.
- `GET /v1/chat/stats?siteId=` shows conversations, answered and unanswered counts, leads, and the recent unanswered questions, which are the pages or facts to add to the site.
- Limits and privacy: 15 messages a minute per address, 10 per visitor, 60 per chat, a daily cap per site (default 500), 500 characters per message. The widget says it is an AI assistant and that chats are saved. Chats are deleted after `retentionDays` (default 90) by a daily job, and `DELETE /v1/chat/conversations/:id` removes one chat and any details left in it. The page address is saved without its query string.
- The widget is drawn inside a shadow root, writes everything with `textContent` (no markup from visitors or the assistant is ever interpreted), keeps a random visitor id in localStorage, and does nothing if the site key is refused.

### npm packages (in `packages/`, not published)
- `@easyhostnet/chat-widget`: `loadChatWidget()`, `openChat()`, `closeChat()` and a React component `ChatWidget` (`@easyhostnet/chat-widget/react`, marked `'use client'` for Next.js). Safe on the server. 
- `@easyhostnet/agent-client`: server-side client for the whole API (`createClient({ apiKey, baseUrl })`, errors as `AgentApiError`).
- To publish: change the scope in each `package.json` if `@easyhostnet` is not yours (create it at npmjs.com first), then in each folder run `npm login` once, `npm pack --dry-run` to check the file list, and `npm publish --access public`. Bump `version` for every later release. Both are MIT licensed.

## Phase 8: dashboard, API reference and pilot
- Dashboard: open `/app` and sign in with a client's API key (kept in the browser tab only). Overview, Business (add the website, rate the profile), Leads, Emails (approve with edits and sources), Sending (DNS records, check, pause, replies), Social, Chat (install code, leads, unanswered questions) and Usage. Plain files in `src/web/`, no build step, a strict content policy and every value drawn as text.
- API reference: `/docs` (searchable) and `/docs/openapi.json`. A test fails if a route is added without a reference entry, or the reverse.
- Safety: with `NODE_ENV=production` the server and worker refuse to start on development defaults (weak `ADMIN_KEY` or `SECRET_KEY`, the default database password, a non-https `PUBLIC_URL`, no `CRAWL_CONTACT`). `APP_DB_PASSWORD` sets the app database password during `npm run migrate`. Each API key is limited to 600 calls a minute (`API_RATE_PER_MIN`). `/health/ready` checks the database and queue.
- Deploy: `Dockerfile` and `docker-compose.yml` (API, worker, Postgres, Redis, migration step). The compose file passes its syntax check; the images were not built here.
- Pilot: `docs/PILOT.md` is the runbook. `node scripts/pilot-report.js` (with `AGENT_API_URL` and `AGENT_API_KEY`) prints the four gates (profile ratings, lead relevance, drafts approved unedited, real emails with bounces and complaints), says WAITING when there is not enough real data, and exits 1 until all pass.
