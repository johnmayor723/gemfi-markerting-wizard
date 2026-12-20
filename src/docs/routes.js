// The API reference. A test checks that every route the server registers is listed here
// and that nothing listed here is missing from the server, so this cannot drift.
// Auth: key = "Authorization: Bearer ma_..." (your API key); admin = "x-admin-key" header; site = public chat site key; none.
const R = (group, auth, summary, input = '') => ({ group, auth, summary, input });

export const DOCS = {
  'GET /health': R('System', 'none', 'Is the server up.'),
  'GET /health/ready': R('System', 'none', 'Is the database and the queue reachable. 503 if not. Use for uptime monitors.'),
  'POST /v1/workspaces': R('System', 'admin', 'Create a client workspace and its first API key (shown once).', 'body: name, keyLabel?'),
  'GET /v1/workspace': R('System', 'key', 'The workspace this key belongs to.'),
  'GET /v1/keys': R('System', 'key', 'List API keys (never the secret).'),
  'POST /v1/keys': R('System', 'key', 'Create another API key (shown once).', 'body: label'),
  'DELETE /v1/keys/:id': R('System', 'key', 'Revoke an API key.'),
  'POST /v1/jobs': R('System', 'key', 'Queue a test job (echo or model.test).', 'body: type, payload?'),
  'GET /v1/jobs/:id': R('System', 'key', 'Status and result of a background job.'),
  'GET /v1/usage': R('System', 'key', 'Model calls, tokens and cost so far, by task.'),

  'POST /v1/profiles': R('Business profile', 'key', 'Read a client website and build its business profile (background job).', 'body: url'),
  'GET /v1/profiles': R('Business profile', 'key', 'List profiles with name, status and rating.'),
  'GET /v1/profiles/:id': R('Business profile', 'key', 'One profile: facts, each with the page it came from.'),
  'PATCH /v1/profiles/:id/rating': R('Business profile', 'key', 'The owner rates the profile 1 to 5 (a pilot measure).', 'body: rating, note?'),
  'GET /v1/profiles/:id/search': R('Business profile', 'key', 'Find the passages of the site closest to a question.', 'query: q'),

  'POST /v1/leads/discover': R('Leads', 'key', 'Find and score leads from URLs, directory pages and web search (background job).', 'body: profileId, icp?, maxLeads?, sources{urls[], directories[], searchQueries[]}'),
  'GET /v1/leads': R('Leads', 'key', 'List leads, best first.', 'query: profileId, status?, minScore?'),
  'GET /v1/leads/stats': R('Leads', 'key', 'Relevance rate (approved / rated): the lead quality measure.', 'query: profileId'),
  'GET /v1/leads/:id': R('Leads', 'key', 'One lead with its score breakdown.'),
  'PATCH /v1/leads/:id': R('Leads', 'key', 'Rate a lead.', 'body: status (approved | rejected | new)'),
  'GET /v1/dnc': R('Leads', 'key', 'This client\'s do-not-contact list.'),
  'POST /v1/dnc': R('Leads', 'key', 'Never contact an email, domain or phone (this client only).', 'body: kind, value, reason?'),
  'DELETE /v1/dnc/:id': R('Leads', 'key', 'Remove a do-not-contact entry of this client.'),
  'POST /v1/admin/dnc': R('Leads', 'admin', 'Platform-wide do-not-contact entry: applies to every client and suppresses existing leads.', 'body: kind, value, reason?'),

  'POST /v1/drafts/generate': R('Drafts', 'key', 'Write email or DM drafts for leads (background job).', 'body: profileId, leadIds[] | top, minScore?, channel, tone?, instruction?'),
  'GET /v1/drafts': R('Drafts', 'key', 'The approval queue, best leads first, each claim with its source.', 'query: profileId, status?'),
  'GET /v1/drafts/stats': R('Drafts', 'key', 'Share of drafts approved with no edits (the draft quality measure).', 'query: profileId'),
  'GET /v1/drafts/:id': R('Drafts', 'key', 'One draft.'),
  'PATCH /v1/drafts/:id': R('Drafts', 'key', 'Edit a draft; the checks run again.', 'body: subject?, body?'),
  'POST /v1/drafts/:id/approve': R('Drafts', 'key', 'Approve a draft (refused if a blocking check fails or the lead opted out).'),
  'POST /v1/drafts/:id/reject': R('Drafts', 'key', 'Reject a draft.', 'body: reason?'),
  'POST /v1/drafts/:id/regenerate': R('Drafts', 'key', 'Write it again with a new instruction or tone.', 'body: instruction?, tone?'),

  'POST /v1/sending-domains': R('Sending', 'key', 'Add a sending domain; returns the SPF, DKIM and DMARC records to publish.', 'body: domain, fromEmail, fromName, postalAddress, timezone?, dailyCapMax?, imap?'),
  'GET /v1/sending-domains': R('Sending', 'key', 'List sending domains with their DNS records and status.'),
  'POST /v1/sending-domains/:id/verify': R('Sending', 'key', 'Check the DNS records; a verified domain can send.'),
  'POST /v1/sending-domains/:id/pause': R('Sending', 'key', 'Stop sending from this domain.'),
  'POST /v1/sending-domains/:id/resume': R('Sending', 'key', 'Resume a paused domain.'),
  'POST /v1/send': R('Sending', 'key', 'Queue approved email drafts for sending (warm-up and window rules apply).', 'body: profileId, draftIds[]? (default: all approved), domainId? (default: your verified domain)'),
  'GET /v1/send/stats': R('Sending', 'key', 'Sent, bounced, complaints and reply counts.'),
  'GET /v1/messages': R('Sending', 'key', 'Outgoing messages and their status.', 'query: status?, limit?'),
  'GET /v1/replies': R('Sending', 'key', 'Replies, sorted into interested, question, not now and so on.', 'query: category?, limit?'),
  'PATCH /v1/replies/:id': R('Sending', 'key', 'Correct a reply\'s category.', 'body: category'),
  'POST /v1/inbound/raw': R('Sending', 'key', 'Hand in a raw received email (webhook for reply capture).', 'body: the raw email (any content type)'),
  'GET /u/:token': R('Sending', 'none', 'Unsubscribe page (shows a confirm button).'),
  'POST /u/:token': R('Sending', 'none', 'One-click unsubscribe; blocks the address for every client.'),

  'POST /v1/social/accounts': R('Social', 'key', 'Add an own account (with token) or an account to watch.', 'body: platform, role, handle, platformUserId?, accessToken?, profileId?, allowAiReplies?, dailyDraftCap?, dailyPostCap?, timezone?'),
  'GET /v1/social/accounts': R('Social', 'key', 'List accounts (never the token).'),
  'PATCH /v1/social/accounts/:id': R('Social', 'key', 'Pause, resume, set limits or replace an expired token.', 'body: status?, accessToken?, allowAiReplies?, dailyDraftCap?, dailyPostCap?, timezone?'),
  'DELETE /v1/social/accounts/:id': R('Social', 'key', 'Remove an account and its history.'),
  'POST /v1/social/accounts/from-profile': R('Social', 'key', 'Add the client\'s own accounts found on its website.', 'body: profileId'),
  'POST /v1/social/accounts/from-leads': R('Social', 'key', 'Watch the website feeds of the best leads.', 'body: profileId, minScore?, limit?'),
  'POST /v1/social/run': R('Social', 'key', 'Check accounts now instead of waiting for the daily pass.', 'body: accountId?'),
  'GET /v1/social/actions': R('Social', 'key', 'Proposed replies and comments to approve.', 'query: status?, accountId?, kind?'),
  'PATCH /v1/social/actions/:id': R('Social', 'key', 'Edit a proposed reply or comment; the checks run again.', 'body: body'),
  'POST /v1/social/actions/:id/approve': R('Social', 'key', 'Approve. Replies on your own posts then post automatically where allowed; comments on other accounts become ready for you to post.'),
  'POST /v1/social/actions/:id/reject': R('Social', 'key', 'Reject.', 'body: reason?'),
  'POST /v1/social/actions/:id/mark-posted': R('Social', 'key', 'You posted it yourself.'),
  'GET /v1/social/comments': R('Social', 'key', 'Comments read on your own posts and how they were sorted.'),
  'GET /v1/social/stats': R('Social', 'key', 'Proposed, approved, posted and waiting counts.'),

  'POST /v1/chat/sites': R('Chat assistant', 'key', 'Create a chat site; returns the install snippet.', 'body: name, profileId, allowedDomains[], greeting?, assistantName?, color?, notice?, allowNoOrigin?, dailyMessageCap?, retentionDays?'),
  'GET /v1/chat/sites': R('Chat assistant', 'key', 'List chat sites with their snippets.'),
  'PATCH /v1/chat/sites/:id': R('Chat assistant', 'key', 'Change a site: domains, look, limits, pause.', 'body: any of the create fields, status?'),
  'POST /v1/chat/sites/:id/rotate-key': R('Chat assistant', 'key', 'New site key; the old one stops working at once.'),
  'DELETE /v1/chat/sites/:id': R('Chat assistant', 'key', 'Delete a site and its chats.'),
  'GET /v1/chat/conversations': R('Chat assistant', 'key', 'Chats, newest first.', 'query: siteId?, limit?'),
  'GET /v1/chat/conversations/:id': R('Chat assistant', 'key', 'One chat with its messages.'),
  'DELETE /v1/chat/conversations/:id': R('Chat assistant', 'key', 'Delete one chat and any details left in it.'),
  'GET /v1/chat/leads': R('Chat assistant', 'key', 'People who left their details.', 'query: siteId?, status?'),
  'PATCH /v1/chat/leads/:id': R('Chat assistant', 'key', 'Mark a chat lead contacted or closed.', 'body: status'),
  'GET /v1/chat/stats': R('Chat assistant', 'key', 'Answered and unanswered counts and the recent unanswered questions.', 'query: siteId?'),
  'GET /chat/widget.js': R('Chat assistant', 'none', 'The widget script that the install snippet loads.'),
  'GET /chat/config': R('Chat assistant', 'site', 'What the widget needs to draw itself (allowed domains only).', 'query: key'),
  'POST /chat/message': R('Chat assistant', 'site', 'A visitor\'s message; returns the assistant\'s reply.', 'body: key, visitorId, text, conversationId?, pageUrl?'),
  'POST /chat/lead': R('Chat assistant', 'site', 'A visitor leaves their details.', 'body: key, visitorId, conversationId, name?, email?, phone?, message?'),

  'GET /docs': R('System', 'none', 'This reference.'),
  'GET /docs/openapi.json': R('System', 'none', 'This reference as an OpenAPI 3 file.'),
  'GET /app': R('System', 'none', 'The dashboard.'),
  'GET /app/:file': R('System', 'none', 'The dashboard\'s own script and style files.'),
};

const AUTH = { key: [{ apiKey: [] }], admin: [{ adminKey: [] }], site: [], none: [] };

export function openapi(version = '0.1.0') {
  const paths = {};
  for (const [k, d] of Object.entries(DOCS)) {
    const [method, p] = k.split(' ');
    const path = p.replace(/:(\w+)/g, '{$1}');
    const params = [...p.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    (paths[path] ||= {})[method.toLowerCase()] = {
      tags: [d.group], summary: d.summary, ...(d.input ? { description: d.input } : {}), parameters: params, security: AUTH[d.auth],
      'x-auth': d.auth, responses: { 200: { description: 'OK' }, 400: { description: 'invalid_request' }, 401: { description: 'missing or invalid key' }, 429: { description: 'rate limited' } },
    };
  }
  return {
    openapi: '3.0.3', info: { title: 'Marketing Agent API', version, description: 'Fields in each description are the request body or query. Errors are JSON: { "error": "code" }.' },
    components: { securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'Authorization: Bearer ma_...' }, adminKey: { type: 'apiKey', in: 'header', name: 'x-admin-key' } } },
    paths,
  };
}
