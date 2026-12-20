# Pilot runbook

The pilot proves the product on real businesses before anyone is charged. Everything below is what has to be true,
in the order it has to be true.

## 1. Before the first client

1. A server with Docker, a domain for the API (for example `agent.yourcompany.com`) and HTTPS in front of it (Caddy or nginx).
2. Copy `.env.example` to `.env` and fill in **every** value. The server refuses to start in production if any of these are weak or missing:
   `ADMIN_KEY` (24+ random characters), `SECRET_KEY` (32+), `APP_DB_PASSWORD`, `PUBLIC_URL` (https), `CRAWL_CONTACT`.
   Make them with `openssl rand -base64 36`.
3. Keys: `OPENROUTER_API_KEY` (research, classify, chat, embeddings) and `ANTHROPIC_API_KEY` (copywriting). `BRAVE_API_KEY` for web search leads.
4. `docker compose up -d --build`. Check `https://YOUR-API/health/ready` returns `{"ok":true}` and open `https://YOUR-API/app`.
5. Mail: an SMTP service you already use (`SMTP_URL`, `SPF_INCLUDE`). Leave `ENABLE_SENDER=0` until step 3 below.
6. Back-ups: schedule `docker compose exec postgres pg_dump -U postgres agent | gzip > agent-$(date +%F).sql.gz` daily and copy it off the machine. Test a restore once.

## 2. Onboard one client (about an hour)

1. `POST /v1/workspaces` with the admin key. Send the client their API key once; it is never shown again.
2. In the dashboard, Business: add their website. Ask the owner to rate the profile 1 to 5. Below 4, look at what it got wrong before going on.
3. Leads: give it 5 to 10 company websites, a directory page or two and a few web searches. The client marks leads "good fit" or "not a fit".
4. Emails: write drafts for the best leads. The client edits and approves. Every draft shows where each statement came from.
5. Sending: add the sending domain, publish the DNS records, press Check. A new domain warms up from 10 a day, so the first week is slow on purpose.
6. Chat: create the site, paste the snippet on the client's website, ask three real questions and check each answer against the site.
7. Social: connect their own account (needs a token and user id from the platform) and add a few accounts to watch.

## 3. Turn on real sending

Only after steps 1 and 2 are done and the owner has seen at least 20 drafts they would send:
set `ENABLE_SENDER=1` in `.env` and `docker compose up -d worker`. This starts sending, the social posting pass, reply capture and the daily chat clean-up.
Watch the first day: `/v1/send/stats` bounce rate under 2%, no complaints. A domain pauses by itself if either is breached.

## 4. The scorecard

```bash
AGENT_API_URL=https://YOUR-API AGENT_API_KEY=ma_... node scripts/pilot-report.js
```

| Gate | Needs |
| --- | --- |
| Profiles | 5+ rated by their owners, average 4 or more |
| Leads | 20+ rated, 70% or more called a good fit |
| Drafts | 20+ decided, 50% or more approved without edits |
| Sending | 200+ real emails, bounces under 2%, complaints under 0.1% |

WAITING means not enough real data yet, not a failure. Dry-run messages never count. Replies, social and chat numbers are shown for information.

## 5. If something goes wrong

- A client asks to stop: `POST /v1/dnc` for their leads, pause the sending domain, and `DELETE /v1/social/accounts/:id` and `DELETE /v1/chat/sites/:id`.
- A leaked chat site key: `POST /v1/chat/sites/:id/rotate-key`, paste the new snippet.
- A leaked API key: create a new one (`POST /v1/keys`), then `DELETE /v1/keys/:id` on the old one.
- A platform-wide opt-out (legal request, someone asks you directly): `POST /v1/admin/dnc`. It reaches every client at once.
- Emails are going wrong: set `ENABLE_SENDER=0` and restart the worker. Nothing sends or posts until you turn it back on.
- A visitor wants their chat deleted: `DELETE /v1/chat/conversations/:id`.

## 6. Known gaps to tell pilot clients about

- No follow-up emails yet; each lead gets one email.
- Sign-in is by API key (one per client, kept in the browser tab). There are no user accounts, passwords or roles yet.
- Chat details people leave are in the dashboard, not emailed to the owner.
- Instagram, Facebook and X connections need the client to supply tokens by hand; there is no "Connect" button yet.
- The model-written parts were developed against a stand-in model. Read the first batch of drafts and chat answers yourself before clients do.
