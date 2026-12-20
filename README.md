# Gemfi Marketing Wizard

An open-source AI marketing agent for small businesses. Point it at a client's website and it will:

1. **Learn the business** from the client's own pages (profile).
2. **Find leads** that match the client's ideal customer, and score them.
3. **Write personal emails or DMs** from facts found on the lead's own site, and hold every one for **human approval**.
4. **Send approved emails** from the client's own domain, with warm-up, unsubscribe links and automatic pausing when bounces or complaints climb.
5. **Read replies**, sort them, and keep a do-not-contact list.
6. **Watch social accounts daily** and draft replies and comments for approval.
7. **Answer visitors on the client's website** with a chat widget that only uses the client's own pages, and hands off to a person when it does not know.

Nothing is sent or posted without a person approving it. Each client (workspace) is isolated from the others with Postgres row-level security.

> **Status: pilot-ready, not battle-tested.** The test suite (51 tests) runs against a real Postgres and Redis, but sending, social posting and model calls have only been tested against local fakes. Run a small pilot with a real client before relying on it. See [docs/PILOT.md](docs/PILOT.md).

## Contents

- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Your first client](#your-first-client)
- [Adding the chat assistant to a website](#adding-the-chat-assistant-to-a-website)
- [npm packages](#npm-packages)
- [Publishing the npm packages](#publishing-the-npm-packages)
- [Running in production](#running-in-production)
- [Choosing models](#choosing-models)
- [Project layout](#project-layout)
- [Known limits](#known-limits)
- [Contributing and licence](#contributing-and-licence)

## Quick start

You need Node 22 or newer, PostgreSQL 14 or newer, and Redis.

```bash
git clone https://github.com/johnmayor723/gemfi-markerting-wizard.git
cd gemfi-markerting-wizard
cp .env.example .env        # then edit it, see "Configuration"
npm install
npm run migrate             # creates the tables and the restricted database role
npm start                   # API on http://localhost:3000
npm run worker              # in a second terminal: background jobs
```

Check it is alive: `curl http://localhost:3000/health`. Open the dashboard at `http://localhost:3000/app` and the API reference at `http://localhost:3000/docs`.

With no model keys set, the agent uses a free mock model, so you can click through everything without spending money. The mock writes plain, generic text. Add a key before judging quality.

Or with Docker:

```bash
cp .env.example .env        # set NODE_ENV, ADMIN_KEY, SECRET_KEY, POSTGRES_PASSWORD, APP_DB_PASSWORD
docker compose up --build
```

Run the tests with `npm test`. They need Postgres and Redis reachable through the addresses in your `.env`.

## Configuration

Everything is set through environment variables (see [.env.example](.env.example)).

| Variable | What it does |
| --- | --- |
| `MIGRATE_URL` | Postgres admin connection, used only by `npm run migrate`. |
| `DATABASE_URL` | Postgres connection for the running app. Uses the restricted `agent_app` role. |
| `APP_DB_PASSWORD` | Password given to `agent_app` when you migrate. Set it before any real deployment. |
| `REDIS_URL` | Redis for the job queue. |
| `ADMIN_KEY` | Secret for platform-level calls such as creating workspaces. Long and random. |
| `SECRET_KEY` | 32+ characters. Encrypts sending-domain DKIM keys. Losing it means re-creating them. |
| `PUBLIC_URL` | The public address of your API. The chat install snippet points here. |
| `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY` | Model providers. Without them the mock model is used. |
| `BRAVE_API_KEY` | Optional web search for lead discovery. |
| `SMTP_URL` | Outgoing mail. **Without it, sending runs in dry-run mode** and nothing leaves the server. |
| `ENABLE_SENDER` | Set to `1` on the worker to switch on real sending, social posting and the hourly and daily schedulers. Off by default. |
| `X_BEARER_TOKEN`, `GRAPH_API_BASE`, `X_API_BASE` | Social platform access. Defaults point to the real APIs. |
| `CRAWL_CONTACT` | Your contact email, shown to website owners in the crawler's user agent. |
| `NODE_ENV` | Set to `production` to make the server refuse weak keys and default passwords. |

## Your first client

All platform calls use the admin key. All client calls use that client's own API key (`Authorization: Bearer ma_...`).

```bash
API=http://localhost:3000

# 1. Create a workspace. The API key is shown once, so save it.
curl -s -X POST $API/v1/workspaces \
  -H "x-admin-key: $ADMIN_KEY" -H 'content-type: application/json' \
  -d '{"name":"Acme Plumbing"}'

KEY=ma_...   # from the response
auth=(-H "Authorization: Bearer $KEY" -H 'content-type: application/json')

# 2. Learn the business from its website.
curl -s -X POST $API/v1/profiles "${auth[@]}" -d '{"url":"https://acmeplumbing.example"}'
# returns a job id; poll GET /v1/jobs/:id, then GET /v1/profiles

# 3. Find leads that fit.
curl -s -X POST $API/v1/leads/discover "${auth[@]}" -d '{
  "profileId":"<profile id>",
  "icp":"property managers in Lagos with 10+ units",
  "sources":{"urls":["https://example-lead.test"],"searchQueries":["property management Lagos"]}
}'

# 4. Draft emails for the best leads, then approve or edit them.
curl -s -X POST $API/v1/drafts/generate "${auth[@]}" -d '{"profileId":"<profile id>","top":10,"channel":"email"}'
curl -s -X POST $API/v1/drafts/<draft id>/approve "${auth[@]}"
```

You can do all of the above from the dashboard at `/app` instead: sign in with the workspace API key, then use Business, Leads, Emails, Sending, Social, Chat and Usage.

### Sending real email

1. Create a sending domain for the client with `POST /v1/sending-domains` (or the Sending tab). The response lists the DNS records to add: SPF, DKIM, DMARC.
2. Add them at the client's DNS host, then call `POST /v1/sending-domains/:id/verify`.
3. Set `SMTP_URL` and run the worker with `ENABLE_SENDER=1`.

New domains warm up on a ramp (10, 20, 40, 80 a day, then the full limit), send only on weekdays between 08:00 and 17:00, and pause themselves if the bounce or complaint rate goes over 2%. Every email carries an unsubscribe link, and unsubscribes go on a platform-wide do-not-contact list.

You are responsible for sending lawfully (for example NDPA in Nigeria, CAN-SPAM in the US, GDPR in the EU). Use the agent only for businesses that have a real reason to hear from your client.

### Social monitoring

Add accounts with `POST /v1/social/accounts` (or `/from-profile`, `/from-leads`). Each day the agent drafts replies and comments for approval.

- On a client's **own** accounts, approved replies are posted automatically for Instagram and Facebook. X replies by AI need `allowAiReplies` switched on, because X requires written approval for that.
- Comments on **other people's** accounts are never posted by the agent. They appear as "manual ready" and the client posts them by hand, then marks them posted.
- At most 3 watch drafts a day; replies go out 5 minutes apart, between 08:00 and 21:00 in the account's time zone.

## Adding the chat assistant to a website

1. Create a chat site for the client: `POST /v1/chat/sites` with `name`, `profileId` and `allowedDomains` (or use the Chat tab).
2. The response (and the dashboard) shows the install snippet:

```html
<script src="https://YOUR-API/chat/widget.js" data-site-key="pk_..." async></script>
```

3. Paste it before `</body>` on any website. It only works from the allowed domains.

The assistant answers only from the client's own pages. If it has no answer, or the visitor asks for a person, a quote or a booking, it shows a short form and the lead appears under Chat. For React, Next.js and other JavaScript apps use the npm package below.

## npm packages

Two small packages live in [`packages/`](packages). They talk to your own deployment of this API.

> They are **not on npm yet**. Until they are published, install them from this repository (see "From GitHub" below). Once they are published, the plain `npm install` commands work.

### `@easyhostnet/chat-widget`: chat widget for React, Next.js and any JavaScript app

```bash
npm install @easyhostnet/chat-widget
```

```jsx
// Next.js app/layout.jsx, or any React layout
import { ChatWidget } from '@easyhostnet/chat-widget/react';

export default function Layout({ children }) {
  return (
    <>
      {children}
      <ChatWidget siteKey="pk_your_key" apiBase="https://agent.example.com" />
    </>
  );
}
```

```js
// Any other app
import { loadChatWidget, openChat } from '@easyhostnet/chat-widget';
await loadChatWidget({ siteKey: 'pk_your_key', apiBase: 'https://agent.example.com' });
openChat();
```

The site key is public. The address your app is served from must be one of the site's allowed domains, or the chat will not appear. Native mobile apps send no web address, so switch on `allowNoOrigin` for that site.

### `@easyhostnet/agent-client`: server-side API client

```bash
npm install @easyhostnet/agent-client
```

```js
import { createClient } from '@easyhostnet/agent-client';

const agent = createClient({
  apiKey: process.env.AGENT_API_KEY,      // a workspace key (ma_...). Keep it secret.
  baseUrl: 'https://agent.example.com',
});

const { leads } = await agent.chat.leads({ status: 'new' });
await agent.drafts.approve('<draft id>');
```

Use it from servers only. Never put the API key in browser code. Failed calls throw `AgentApiError` with `status` and `body`. The full method list is in [`packages/client/index.d.ts`](packages/client/index.d.ts).

### From GitHub (before the packages are on npm)

```bash
git clone https://github.com/johnmayor723/gemfi-markerting-wizard.git
cd gemfi-markerting-wizard/packages/chat-widget
npm pack                      # creates easyhostnet-chat-widget-0.1.0.tgz
cd /path/to/your-app
npm install /path/to/gemfi-markerting-wizard/packages/chat-widget/easyhostnet-chat-widget-0.1.0.tgz
```

Repeat with `packages/client` for the API client.

## Publishing the npm packages

Publishing is a manual step, done by the repository owner. Do it for each package folder (`packages/chat-widget` and `packages/client`).

1. **Pick the scope.** The packages are named `@easyhostnet/...`. If you do not own that npm organisation, create it at npmjs.com first, or change the `name` in each `package.json` to your own scope, for example `@your-org/chat-widget`. Then update the names in the READMEs.
2. **Log in** once: `npm login`.
3. **Check what will be published**, from inside the package folder:
   ```bash
   npm pack --dry-run
   ```
   It should list only `index.js`, `index.d.ts`, (`react.js`, `react.d.ts`), `README.md`, `LICENSE` and `package.json`.
4. **Publish**:
   ```bash
   npm publish --access public
   ```
   For a scoped package the first publish needs `--access public`. (The `publishConfig` in each `package.json` also sets this.) If your account has two-factor authentication, npm will ask for a code.
5. **Later releases**: bump the version first (`npm version patch`, `minor` or `major`), then publish again. A published version number can never be reused.
6. After publishing, check `npm view @easyhostnet/chat-widget` and try a fresh `npm install` in an empty folder.

Tip: turn on npm provenance and publish from CI later (`npm publish --provenance --access public`) so users can see which commit a release came from.

## Running in production

- Set `NODE_ENV=production`. The server then refuses to start with a weak `ADMIN_KEY` or `SECRET_KEY`, the default database password, a `PUBLIC_URL` that is not https, a missing `CRAWL_CONTACT`, or `ALLOW_PRIVATE_HOSTS` set.
- Use `docker-compose.yml` as a starting point: it runs migrate, the API, the worker, Postgres and Redis. Put the API behind HTTPS (Caddy, nginx or your host's proxy).
- Run exactly one worker with `ENABLE_SENDER=1`. It owns the schedulers for sending, social ticks and chat clean-up.
- `GET /health` is a liveness check and `GET /health/ready` checks the database and Redis.
- API keys are rate-limited to 600 requests a minute (`API_RATE_PER_MIN`).
- Back up Postgres, and keep a copy of `SECRET_KEY` somewhere safe.
- The pilot scorecard (`AGENT_API_URL=... AGENT_API_KEY=... npm run pilot`) reports whether a client has met the gates in [docs/PILOT.md](docs/PILOT.md) before you scale up.

## Choosing models

Which model does which job is set in [`config/models.json`](config/models.json): `research`, `classify`, `chat`, `copy`, `copy_cheap` and `embed`. Change a model id there; no code changes are needed. Every call's token use and cost is logged per workspace (`GET /v1/usage`).

The listed ids and prices are examples from December 2026. Check each provider's page before budgeting. Open-weight models served through OpenRouter keep costs low for classification and chat. Use a stronger model for the email copy, since that is what the client's prospects read.

## Project layout

```
src/            API, worker, and all features (crawl, leads, drafts, mail, social, chat)
src/web/        Dashboard (plain HTML, CSS and JS, no build step)
src/docs/       API reference table (a test fails if a route is undocumented)
migrations/     SQL migrations, applied in order by npm run migrate
config/         Model routing
packages/       The two npm packages
scripts/        Pilot scorecard
test/           Test suite (npm test)
docs/           PILOT.md (pilot runbook) and BUILD-NOTES.md (phase-by-phase notes)
```

## Known limits

- No automatic follow-up emails yet.
- Sign-in is by API key only. There are no user accounts or passwords.
- Chat leads show in the dashboard but are not emailed to the business owner.
- Social tokens are pasted in by hand. There is no OAuth connect flow.
- Reply sorting uses rules and a model, not a trained classifier.
- Embeddings are stored as plain arrays, since pgvector is not required. Fine for a few thousand passages per client, not for millions.
- Real SMTP, Instagram, Facebook and X calls and the dashboard in real browsers have not yet been tested outside the test suite's fakes.

## Contributing and licence

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first, and report security problems privately as described in [SECURITY.md](SECURITY.md).

Released under the [MIT licence](LICENSE). The software sends email and posts to social platforms on your behalf: you are responsible for following the law and each platform's rules where you use it.
