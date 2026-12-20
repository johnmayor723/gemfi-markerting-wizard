// Calls the Marketing Agent API with your API key. Use it on a server, never in a browser:
// the API key is a secret (the chat site key is the only public one).
export class AgentApiError extends Error {
  constructor(status, body) {
    super(`${status}: ${body?.error || body?.detail || 'request failed'}`);
    this.name = 'AgentApiError';
    this.status = status;
    this.body = body;
  }
}

export function createClient({ apiKey, baseUrl, fetch: f = globalThis.fetch } = {}) {
  if (!apiKey || !baseUrl) throw new Error('createClient needs apiKey and baseUrl');
  const root = String(baseUrl).replace(/\/$/, '') + '/v1';
  const qs = (o) => { const p = new URLSearchParams(Object.entries(o || {}).filter(([, v]) => v !== undefined && v !== null)); const s = p.toString(); return s ? `?${s}` : ''; };
  async function request(method, path, { query, body } = {}) {
    const res = await f(root + path + qs(query), {
      method,
      headers: { authorization: `Bearer ${apiKey}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = { detail: text.slice(0, 200) }; }
    if (!res.ok) throw new AgentApiError(res.status, json);
    return json;
  }
  const get = (p, query) => request('GET', p, { query });
  const post = (p, body = {}) => request('POST', p, { body });
  const patch = (p, body) => request('PATCH', p, { body });
  const del = (p) => request('DELETE', p);
  const e = encodeURIComponent;
  return {
    request,
    workspace: () => get('/workspace'),
    usage: () => get('/usage'),
    job: (id) => get(`/jobs/${e(id)}`),
    profiles: { create: (b) => post('/profiles', b), list: () => get('/profiles'), get: (id) => get(`/profiles/${e(id)}`), search: (id, q) => get(`/profiles/${e(id)}/search`, { q }) },
    leads: {
      discover: (b) => post('/leads/discover', b), list: (q) => get('/leads', q), get: (id) => get(`/leads/${e(id)}`),
      rate: (id, status) => patch(`/leads/${e(id)}`, { status }), stats: (profileId) => get('/leads/stats', { profileId }),
    },
    dnc: { list: () => get('/dnc'), add: (b) => post('/dnc', b), remove: (id) => del(`/dnc/${e(id)}`) },
    drafts: {
      generate: (b) => post('/drafts/generate', b), list: (q) => get('/drafts', q), get: (id) => get(`/drafts/${e(id)}`),
      edit: (id, b) => patch(`/drafts/${e(id)}`, b), approve: (id) => post(`/drafts/${e(id)}/approve`), reject: (id, reason) => post(`/drafts/${e(id)}/reject`, { reason }),
      regenerate: (id, b) => post(`/drafts/${e(id)}/regenerate`, b), stats: (profileId) => get('/drafts/stats', { profileId }),
    },
    sending: {
      domains: { create: (b) => post('/sending-domains', b), list: () => get('/sending-domains'), verify: (id) => post(`/sending-domains/${e(id)}/verify`), pause: (id) => post(`/sending-domains/${e(id)}/pause`), resume: (id) => post(`/sending-domains/${e(id)}/resume`) },
      send: (b) => post('/send', b), stats: () => get('/send/stats'), messages: (q) => get('/messages', q),
      replies: (q) => get('/replies', q), updateReply: (id, b) => patch(`/replies/${e(id)}`, b),
    },
    social: {
      addAccount: (b) => post('/social/accounts', b), accounts: () => get('/social/accounts'), updateAccount: (id, b) => patch(`/social/accounts/${e(id)}`, b), removeAccount: (id) => del(`/social/accounts/${e(id)}`),
      fromProfile: (profileId) => post('/social/accounts/from-profile', { profileId }), fromLeads: (b) => post('/social/accounts/from-leads', b),
      run: (accountId) => post('/social/run', accountId ? { accountId } : {}),
      actions: (q) => get('/social/actions', q), editAction: (id, body) => patch(`/social/actions/${e(id)}`, { body }),
      approve: (id) => post(`/social/actions/${e(id)}/approve`), reject: (id, reason) => post(`/social/actions/${e(id)}/reject`, { reason }), markPosted: (id) => post(`/social/actions/${e(id)}/mark-posted`),
      comments: () => get('/social/comments'), stats: () => get('/social/stats'),
    },
    chat: {
      createSite: (b) => post('/chat/sites', b), sites: () => get('/chat/sites'), updateSite: (id, b) => patch(`/chat/sites/${e(id)}`, b),
      rotateKey: (id) => post(`/chat/sites/${e(id)}/rotate-key`), removeSite: (id) => del(`/chat/sites/${e(id)}`),
      conversations: (q) => get('/chat/conversations', q), conversation: (id) => get(`/chat/conversations/${e(id)}`), deleteConversation: (id) => del(`/chat/conversations/${e(id)}`),
      leads: (q) => get('/chat/leads', q), updateLead: (id, status) => patch(`/chat/leads/${e(id)}`, { status }), stats: (siteId) => get('/chat/stats', { siteId }),
    },
  };
}
