(function () {
// The dashboard. No build step: plain modules. Everything shown is inserted as text, never as markup,
// so nothing from a website, a comment or a visitor can run as code here.
const root = document.getElementById('root');
const h = (tag, a = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(a)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else if (v != null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
};
const store = { get: (k) => { try { return sessionStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch { /* private mode */ } }, del: (k) => { try { sessionStorage.removeItem(k); } catch { /* ignore */ } } };
let toastTimer;
function toast(msg, bad) {
  let t = document.getElementById('toast');
  if (!t) { t = h('div', { id: 'toast', role: 'status' }); document.body.append(t); }
  t.textContent = msg; t.className = bad ? 'err' : ''; t.style.display = 'block';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.style.display = 'none'; }, bad ? 6000 : 2500);
}
async function api(method, path, body) {
  const res = await fetch('/v1' + path, { method, headers: { authorization: 'Bearer ' + store.get('ma_key'), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => null);
  if (res.status === 401) { store.del('ma_key'); render(); throw new Error('Please sign in again'); }
  if (!res.ok) { const e = new Error(j?.detail || j?.error || `error ${res.status}`); e.body = j; e.status = res.status; throw e; }
  return j;
}
const act = (fn, done) => async (ev) => {
  const b = ev?.currentTarget; if (b) b.disabled = true;
  try { const r = await fn(ev); if (done) toast(done); await render(); return r; }
  catch (e) { toast(e.message, true); if (b) b.disabled = false; }
};
const ago = (d) => (d ? new Date(d).toLocaleString() : '');
const pct = (n) => (n == null ? 'not enough data' : Math.round(n * 100) + '%');
const tag = (t, kind) => h('span', { class: 'tag ' + (kind || '') }, t);
const copy = (text) => async (ev) => { try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Could not copy: select the text and copy it', true); } ev.currentTarget.blur(); };
const field = (label, el) => h('div', {}, h('label', {}, label), el);
const lines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);

let profiles = [];
const profileId = () => store.get('ma_profile');
async function loadProfiles() {
  profiles = (await api('GET', '/profiles')).profiles;
  const ready = profiles.filter((p) => p.status === 'ready');
  if (!ready.find((p) => p.id === profileId())) { if (ready[0]) store.set('ma_profile', ready[0].id); else store.del('ma_profile'); }
}
const needProfile = () => (profileId() ? null : h('div', { class: 'card' }, 'Add your business website first, under Business.'));

// ---------- views ----------
const views = {};

views.overview = async () => {
  const pid = profileId();
  const [usage, ws] = await Promise.all([api('GET', '/usage'), api('GET', '/workspace')]);
  const q = pid ? `?profileId=${pid}` : '';
  const [leads, drafts, send, social, chat] = await Promise.all([
    pid ? api('GET', '/leads/stats' + q) : null, pid ? api('GET', '/drafts/stats' + q) : null,
    api('GET', '/send/stats'), api('GET', '/social/stats'), api('GET', '/chat/stats'),
  ]);
  const cost = usage.usage.reduce((s, r) => s + (r.cost_usd || 0), 0);
  const card = (title, big, note) => h('div', { class: 'card' }, h('div', { class: 'muted' }, title), h('div', { class: 'num' }, big), h('div', { class: 'muted' }, note));
  const dom = send.domains[0];
  return h('div', {},
    h('h1', {}, ws.name),
    h('div', { class: 'grid' },
      card('Lead relevance', leads ? pct(leads.relevanceRate) : '-', leads ? `${leads.ratedCount} rated of ${leads.total ?? ''}`.trim() : 'add a website first'),
      card('Drafts approved unedited', drafts ? pct(drafts.approvedUneditedRate) : '-', drafts ? `${drafts.pending} waiting for you` : ''),
      card('Emails sent', dom ? String((dom.counts.sent || 0) + (dom.counts.dry_run || 0)) : '0', dom ? `bounce ${pct(dom.bounceRate)}, complaints ${pct(dom.complaintRate)}` : 'no sending domain yet'),
      card('Social to approve', String(social.pending), `${social.waiting_for_you} ready for you to post`),
      card('Chat questions', String(chat.visitor_messages || 0), `${chat.unanswered || 0} unanswered, ${chat.leads || 0} leads`),
      card('Model spend', '$' + cost.toFixed(2), 'since the start')));
};

views.business = async () => {
  const url = h('input', { type: 'url', placeholder: 'https://yourbusiness.com', 'aria-label': 'Website address' });
  const rows = profiles.map((p) => h('tr', {},
    h('td', {}, p.name || p.source_url, h('div', { class: 'muted' }, p.source_url)),
    h('td', {}, tag(p.status, p.status === 'ready' ? 'ok' : p.status === 'failed' ? 'bad' : 'warn')),
    h('td', {}, p.status === 'ready' ? h('span', {}, [1, 2, 3, 4, 5].map((n) => h('button', { class: p.rating === n ? 'p' : '', 'aria-label': `Rate ${n}`, onclick: act(() => api('PATCH', `/profiles/${p.id}/rating`, { rating: n }), 'Thanks') }, String(n)))) : ''),
    h('td', {}, p.status === 'ready' ? h('button', { onclick: () => { store.set('ma_profile', p.id); toast('Selected'); render(); } }, p.id === profileId() ? 'Selected' : 'Use this') : '')));
  const sel = profiles.find((p) => p.id === profileId());
  let facts = null;
  if (sel) { const full = await api('GET', `/profiles/${sel.id}`); const pr = full.profile || {}; facts = h('div', { class: 'card' }, h('b', {}, 'What we understood about ' + (pr.name?.value || 'your business')), h('p', {}, pr.summary || pr.description?.value || ''), (pr.offerings || []).length ? h('p', { class: 'muted' }, 'Offers: ' + pr.offerings.join(', ')) : null, h('p', { class: 'muted' }, 'Rate it above: 5 means exactly right, 1 means wrong.')); }
  return h('div', {}, h('h1', {}, 'Business'),
    h('div', { class: 'card' }, field('Your website', url), h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'p', onclick: act(() => api('POST', '/profiles', { url: url.value }), 'Reading your website. This takes a minute.') }, 'Build my profile'))),
    facts, profiles.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Website', 'Status', 'Your rating', ''].map((x) => h('th', {}, x)))), h('tbody', {}, rows)) : null);
};

views.leads = async () => {
  const miss = needProfile(); if (miss) return h('div', {}, h('h1', {}, 'Leads'), miss);
  const pid = profileId();
  const urls = h('textarea', { placeholder: 'One company website per line', 'aria-label': 'Company websites' });
  const dirs = h('textarea', { placeholder: 'One directory or listing page per line', 'aria-label': 'Directory pages' });
  const searches = h('textarea', { placeholder: 'One web search per line, for example: wedding planners in Lagos', 'aria-label': 'Searches' });
  const icp = h('input', { placeholder: 'Who is the ideal customer? (optional)', 'aria-label': 'Ideal customer' });
  const { leads } = await api('GET', `/leads?profileId=${pid}&limit=100`);
  return h('div', {}, h('h1', {}, 'Leads'),
    h('div', { class: 'card' }, h('b', {}, 'Find leads'), field('Company websites', urls), field('Directory pages', dirs), field('Web searches', searches), field('Ideal customer', icp),
      h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'p', onclick: act(() => api('POST', '/leads/discover', { profileId: pid, icp: icp.value || undefined, sources: { urls: lines(urls.value), directories: lines(dirs.value), searchQueries: lines(searches.value) } }), 'Searching. Refresh in a minute.') }, 'Find leads'))),
    h('table', {}, h('thead', {}, h('tr', {}, ['Company', 'Score', 'Status', 'Rate'].map((x) => h('th', {}, x)))), h('tbody', {},
      leads.map((l) => h('tr', {}, h('td', {}, l.name, h('div', { class: 'muted' }, l.domain)), h('td', {}, String(l.score ?? '')),
        h('td', {}, tag(l.status, l.status === 'approved' ? 'ok' : l.status === 'rejected' || l.status === 'suppressed' ? 'bad' : '')),
        h('td', {}, l.status === 'suppressed' ? 'Opted out' : h('span', { class: 'row' }, h('button', { onclick: act(() => api('PATCH', `/leads/${l.id}`, { status: 'approved' })) }, 'Good fit'), h('button', { class: 'd', onclick: act(() => api('PATCH', `/leads/${l.id}`, { status: 'rejected' })) }, 'Not a fit'))))))));
};

const flagsView = (flags) => h('div', {}, flags.map((f) => h('div', { class: 'flag ' + f.level }, (f.level === 'block' ? 'Must fix: ' : 'Check: ') + f.detail)));
const sourcesView = (claims) => (claims || []).length ? h('details', {}, h('summary', { class: 'muted' }, 'Where each statement came from'), claims.map((c) => h('div', { class: 'muted' }, '"' + c.text + '" from ', (c.sources || []).map((s) => s.url).join(', ')))) : null;

views.drafts = async () => {
  const miss = needProfile(); if (miss) return h('div', {}, h('h1', {}, 'Emails to approve'), miss);
  const pid = profileId();
  const n = h('input', { type: 'number', value: '10', min: '1', max: '50', style: 'width:80px', 'aria-label': 'How many' });
  const { drafts } = await api('GET', `/drafts?profileId=${pid}&status=pending`);
  return h('div', {}, h('h1', {}, 'Emails to approve'),
    h('div', { class: 'card row' }, 'Write drafts for the best', n, 'leads', h('button', { class: 'p', onclick: act(() => api('POST', '/drafts/generate', { profileId: pid, top: Number(n.value) || 10, channel: 'email' }), 'Writing. Refresh in a minute.') }, 'Write drafts')),
    drafts.length ? null : h('div', { class: 'muted' }, 'Nothing waiting.'),
    drafts.map((d) => {
      const subject = h('input', { value: d.subject || '', 'aria-label': 'Subject' }); const body = h('textarea', { 'aria-label': 'Message', style: 'min-height:150px' }); body.value = d.body;
      return h('div', { class: 'card' }, h('div', { class: 'row' }, h('b', {}, d.lead_name), tag('score ' + (d.lead_score ?? '?')), h('span', { class: 'muted' }, d.lead_domain)),
        field('Subject', subject), field('Message', body), flagsView(d.flags), sourcesView(d.claims),
        h('div', { class: 'row', style: 'margin-top:8px' },
          h('button', { onclick: act(() => api('PATCH', `/drafts/${d.id}`, { subject: subject.value, body: body.value }), 'Saved') }, 'Save changes'),
          h('button', { class: 'p', disabled: d.blocked, onclick: act(async () => { await api('PATCH', `/drafts/${d.id}`, { subject: subject.value, body: body.value }); await api('POST', `/drafts/${d.id}/approve`); }, 'Approved') }, 'Approve'),
          h('button', { class: 'd', onclick: act(() => api('POST', `/drafts/${d.id}/reject`, {}), 'Rejected') }, 'Reject')));
    }));
};

views.sending = async () => {
  const pid = profileId();
  const { domains } = await api('GET', '/sending-domains');
  const stats = (await api('GET', '/send/stats')).domains;
  const { replies } = await api('GET', '/replies?limit=30');
  const f = Object.fromEntries(['domain', 'fromEmail', 'fromName', 'postalAddress'].map((k) => [k, h('input', { 'aria-label': k })]));
  const CATS = ['interested', 'question', 'not_now', 'not_interested', 'unsubscribe', 'auto_reply', 'other'];
  const pick = (r) => h('select', { 'aria-label': 'Category', onchange: act((ev) => api('PATCH', `/replies/${r.id}`, { category: ev.target.value }), 'Updated') },
    CATS.concat(CATS.includes(r.category) ? [] : [r.category]).map((c) => h('option', { value: c, selected: c === r.category }, c.replace('_', ' '))));
  const replyRow = (r) => h('tr', {}, h('td', {}, r.lead_name || r.from_email, h('div', { class: 'muted' }, ago(r.received_at))), h('td', {}, (r.body_text || '').slice(0, 240)), h('td', {}, pick(r)));
  const repliesView = replies.length
    ? h('table', {}, h('thead', {}, h('tr', {}, ['From', 'Message', 'Sorted as'].map((x) => h('th', {}, x)))), h('tbody', {}, replies.map(replyRow)))
    : h('div', { class: 'muted' }, 'No replies yet.');
  return h('div', {}, h('h1', {}, 'Sending'),
    domains.map((d) => { const st = stats.find((s) => s.domain === d.domain);
      return h('div', { class: 'card' }, h('div', { class: 'row' }, h('b', {}, d.domain), tag(d.status, d.status === 'verified' ? 'ok' : d.status === 'paused' ? 'bad' : 'warn'), st ? h('span', { class: 'muted' }, `limit today ${st.todaysLimit}, bounce ${pct(st.bounceRate)}`) : null),
        d.paused_reason ? h('div', { class: 'flag block' }, 'Paused: ' + d.paused_reason) : null,
        d.status === 'pending' ? h('div', {}, h('p', { class: 'muted' }, 'Add these DNS records where your domain is managed, then press Check.'), (d.records || []).map((r) => h('div', {}, h('div', { class: 'muted' }, `${r.type} ${r.name}`), h('pre', {}, r.value), h('button', { onclick: copy(r.value) }, 'Copy')))) : null,
        h('div', { class: 'row', style: 'margin-top:8px' }, d.status === 'pending' ? h('button', { class: 'p', onclick: act(async () => { const r = await api('POST', `/sending-domains/${d.id}/verify`); if (r.status !== 'verified') throw new Error('Not verified yet: ' + JSON.stringify(r.checks || r.failed || r)); }, 'Verified') }, 'Check records') : null,
          d.status === 'verified' ? h('button', { onclick: act(() => api('POST', `/sending-domains/${d.id}/pause`), 'Paused') }, 'Pause') : null,
          d.status === 'paused' ? h('button', { onclick: act(() => api('POST', `/sending-domains/${d.id}/resume`), 'Resumed') }, 'Resume') : null)); }),
    h('div', { class: 'card' }, h('b', {}, 'Add a sending domain'), field('Domain (for example mail.yourbusiness.com)', f.domain), field('From email', f.fromEmail), field('From name', f.fromName), field('Postal address (shown in every email)', f.postalAddress),
      h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'p', onclick: act(() => api('POST', '/sending-domains', { domain: f.domain.value, fromEmail: f.fromEmail.value, fromName: f.fromName.value, postalAddress: f.postalAddress.value }), 'Added') }, 'Add domain'))),
    pid ? h('div', { class: 'card row' }, 'Send every approved email now (limits and sending hours still apply)', h('button', { class: 'p', onclick: act(async () => { const r = await api('POST', '/send', { profileId: pid }); toast(`Queued ${r.queued ?? 0}`); }) }, 'Send approved')) : null,
    h('h2', {}, 'Replies'), repliesView);
};

views.social = async () => {
  const [{ accounts }, { actions }] = await Promise.all([api('GET', '/social/accounts'), api('GET', '/social/actions?status=pending')]);
  const ready = (await api('GET', '/social/actions?status=manual_ready')).actions;
  const f = { platform: h('select', { 'aria-label': 'Platform' }, ['instagram', 'facebook', 'x', 'web'].map((p) => h('option', {}, p))), role: h('select', { 'aria-label': 'Role' }, ['own', 'watch'].map((p) => h('option', {}, p))), handle: h('input', { 'aria-label': 'Handle' }), uid: h('input', { 'aria-label': 'Platform user id' }), tok: h('input', { 'aria-label': 'Access token', autocomplete: 'off' }) };
  const card = (a, manual) => { const body = h('textarea', { 'aria-label': 'Text' }); body.value = a.body;
    return h('div', { class: 'card' }, h('div', { class: 'row' }, tag(a.kind), h('b', {}, '@' + a.account_handle), a.comment_category ? tag(a.comment_category, a.comment_category === 'complaint' ? 'bad' : '') : null),
      h('div', { class: 'muted' }, a.kind === 'reply' ? `${a.comment_author || 'Someone'} wrote: ${a.comment_text}` : `Post: ${(a.post_text || '').slice(0, 280)}`), a.post_url ? h('div', { class: 'muted' }, a.post_url) : null,
      manual ? h('pre', {}, a.body) : field('Your reply', body), flagsView(a.flags || []),
      h('div', { class: 'row', style: 'margin-top:8px' }, manual ? [h('button', { onclick: copy(a.body) }, 'Copy text'), h('button', { class: 'p', onclick: act(() => api('POST', `/social/actions/${a.id}/mark-posted`), 'Done') }, 'I posted it')] : [
        h('button', { onclick: act(() => api('PATCH', `/social/actions/${a.id}`, { body: body.value }), 'Saved') }, 'Save changes'),
        h('button', { class: 'p', disabled: a.blocked, onclick: act(async () => { await api('PATCH', `/social/actions/${a.id}`, { body: body.value }); const r = await api('POST', `/social/actions/${a.id}/approve`); toast(r.willPostAutomatically ? 'Approved. It will post by itself.' : 'Approved. Post it yourself from the list below.'); }) }, 'Approve')],
        h('button', { class: 'd', onclick: act(() => api('POST', `/social/actions/${a.id}/reject`, {}), 'Rejected') }, 'Reject'))); };
  return h('div', {}, h('h1', {}, 'Social'),
    h('div', { class: 'row' }, h('button', { onclick: act(() => api('POST', '/social/run', {}), 'Checking your accounts') }, 'Check now')),
    h('h2', {}, 'To approve'), actions.length ? actions.map((a) => card(a, false)) : h('div', { class: 'muted' }, 'Nothing waiting.'),
    h('h2', {}, 'Ready for you to post'), ready.length ? ready.map((a) => card(a, true)) : h('div', { class: 'muted' }, 'Nothing waiting.'),
    h('h2', {}, 'Accounts'), h('table', {}, h('thead', {}, h('tr', {}, ['Account', 'Role', 'Status', ''].map((x) => h('th', {}, x)))), h('tbody', {}, accounts.map((a) => h('tr', {}, h('td', {}, `${a.platform} ${a.handle}`, a.last_error ? h('div', { class: 'flag block' }, a.last_error) : null), h('td', {}, a.role), h('td', {}, tag(a.status, a.status === 'active' ? 'ok' : 'warn')),
      h('td', {}, a.status === 'paused' ? h('button', { onclick: act(() => api('PATCH', `/social/accounts/${a.id}`, { status: 'active' })) }, 'Resume') : h('button', { onclick: act(() => api('PATCH', `/social/accounts/${a.id}`, { status: 'paused' })) }, 'Pause')))))),
    h('div', { class: 'card' }, h('b', {}, 'Add an account'), field('Platform', f.platform), field('Own account or one to watch', f.role), field('Handle (or feed address for web)', f.handle), field('Platform user id (own accounts and X)', f.uid), field('Access token (own accounts)', f.tok),
      h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'p', onclick: act(() => api('POST', '/social/accounts', { platform: f.platform.value, role: f.role.value, handle: f.handle.value, platformUserId: f.uid.value || undefined, accessToken: f.tok.value || undefined, profileId: profileId() || undefined }), 'Added') }, 'Add'))));
};

views.chat = async () => {
  const pid = profileId();
  const [{ sites }, { leads }, stats] = await Promise.all([api('GET', '/chat/sites'), api('GET', '/chat/leads'), api('GET', '/chat/stats')]);
  const name = h('input', { 'aria-label': 'Site name' }); const doms = h('input', { placeholder: 'yourbusiness.com, shop.yourbusiness.com', 'aria-label': 'Allowed domains' });
  return h('div', {}, h('h1', {}, 'Website chat'),
    sites.map((s) => h('div', { class: 'card' }, h('div', { class: 'row' }, h('b', {}, s.name), tag(s.status, s.status === 'active' ? 'ok' : 'warn'), h('span', { class: 'muted' }, 'works on: ' + s.allowed_domains.join(', '))),
      h('p', { class: 'muted' }, 'Paste this just before the closing body tag of your website:'), h('pre', {}, s.snippet),
      h('div', { class: 'row' }, h('button', { class: 'p', onclick: copy(s.snippet) }, 'Copy code'),
        h('button', { onclick: act(() => api('PATCH', `/chat/sites/${s.id}`, { status: s.status === 'active' ? 'paused' : 'active' })) }, s.status === 'active' ? 'Pause' : 'Turn on'),
        h('button', { class: 'd', onclick: act(() => { if (!confirm('The old code stops working at once. Continue?')) throw new Error('Cancelled'); return api('POST', `/chat/sites/${s.id}/rotate-key`); }, 'New code made. Paste it again.') }, 'Replace key')))),
    pid ? h('div', { class: 'card' }, h('b', {}, 'Add the chat to a website'), field('Name', name), field('Websites it may appear on (comma separated)', doms),
      h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'p', onclick: act(() => api('POST', '/chat/sites', { name: name.value, profileId: pid, allowedDomains: doms.value.split(',').map((x) => x.trim()).filter(Boolean) }), 'Created') }, 'Create'))) : needProfile(),
    h('h2', {}, 'People who left their details'), leads.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Who', 'Contact', 'Message', ''].map((x) => h('th', {}, x)))), h('tbody', {}, leads.map((l) => h('tr', {}, h('td', {}, l.name || 'Visitor', h('div', { class: 'muted' }, ago(l.created_at))), h('td', {}, [l.email, l.phone].filter(Boolean).join(' / ')), h('td', {}, l.message || ''),
      h('td', {}, l.status === 'new' ? h('button', { onclick: act(() => api('PATCH', `/chat/leads/${l.id}`, { status: 'contacted' })) }, 'Mark contacted') : tag(l.status)))))) : h('div', { class: 'muted' }, 'None yet.'),
    h('h2', {}, 'Questions it could not answer'), stats.unansweredQuestions?.length ? h('div', { class: 'card' }, h('p', { class: 'muted' }, 'Add these answers to your website and rebuild your profile.'), stats.unansweredQuestions.map((q) => h('div', {}, '• ' + q.question))) : h('div', { class: 'muted' }, 'None.'));
};

views.usage = async () => {
  const u = await api('GET', '/usage');
  return h('div', {}, h('h1', {}, 'Usage'), h('table', {}, h('thead', {}, h('tr', {}, ['Task', 'Calls', 'Tokens in', 'Tokens out', 'Cost'].map((x) => h('th', {}, x)))), h('tbody', {}, u.usage.map((r) => h('tr', {}, h('td', {}, r.task), h('td', {}, String(r.calls)), h('td', {}, String(r.input_tokens)), h('td', {}, String(r.output_tokens)), h('td', {}, '$' + (r.cost_usd || 0).toFixed(4)))))),
    h('p', { class: 'muted' }, 'API reference: ', h('a', { href: '/docs' }, '/docs')));
};

const NAV = [['overview', 'Overview'], ['business', 'Business'], ['leads', 'Leads'], ['drafts', 'Emails'], ['sending', 'Sending'], ['social', 'Social'], ['chat', 'Chat'], ['usage', 'Usage']];

function login() {
  const key = h('input', { type: 'password', placeholder: 'ma_...', autocomplete: 'off', 'aria-label': 'API key' });
  const go = async (ev) => {
    ev.preventDefault();
    store.set('ma_key', key.value.trim());
    try { await api('GET', '/workspace'); render(); } catch (e) { store.del('ma_key'); toast(e.message === 'Please sign in again' ? 'That key was not accepted' : e.message, true); }
  };
  root.replaceChildren(h('div', { class: 'login' }, h('h1', {}, 'Marketing Agent'), h('form', { class: 'card', onsubmit: go }, field('Your API key', key), h('div', { style: 'margin-top:10px' }, h('button', { class: 'p', type: 'submit' }, 'Sign in'))), h('p', { class: 'muted' }, 'Your key stays in this browser tab and is forgotten when you close it.')));
}

let rendering = 0;
async function render() {
  const mine = ++rendering;
  if (!store.get('ma_key')) return login();
  const page = (location.hash || '#overview').slice(1);
  const view = views[page] || views.overview;
  try {
    await loadProfiles();
    const body = await view();
    if (mine !== rendering) return;
    const sel = profiles.find((p) => p.id === profileId());
    root.replaceChildren(
      h('header', {}, h('b', {}, 'Marketing Agent'), h('nav', {}, NAV.map(([k, t]) => h('a', { href: '#' + k, class: k === (views[page] ? page : 'overview') ? 'on' : '' }, t))),
        sel ? h('span', { class: 'muted' }, sel.name || sel.source_url) : null, h('button', { onclick: () => { store.del('ma_key'); store.del('ma_profile'); render(); } }, 'Sign out')),
      h('main', {}, body));
  } catch (e) { if (mine === rendering && store.get('ma_key')) { root.replaceChildren(h('main', {}, h('h1', {}, 'Something went wrong'), h('p', {}, e.message), h('button', { onclick: render }, 'Try again'))); } }
}
window.addEventListener('hashchange', render);
render();
})();
