(async function () {
const root = document.getElementById('root');
const h = (tag, a = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(a)) if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v != null && v !== false) e.setAttribute(k, v); for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c))); return e; };
const spec = await (await fetch('/docs/openapi.json')).json();
const groups = {};
for (const [path, ops] of Object.entries(spec.paths)) for (const [method, op] of Object.entries(ops)) (groups[op.tags[0]] ||= []).push({ method: method.toUpperCase(), path, op });
const search = h('input', { placeholder: 'Search the API', 'aria-label': 'Search' });
const list = h('div');
const AUTH = { key: 'API key', admin: 'admin key', site: 'public site key', none: 'no key' };
function draw() {
  const q = search.value.toLowerCase();
  list.textContent = '';
  for (const [g, eps] of Object.entries(groups)) {
    const hit = eps.filter((e) => !q || `${e.method} ${e.path} ${e.op.summary} ${e.op.description || ''}`.toLowerCase().includes(q));
    if (!hit.length) continue;
    list.append(h('h2', {}, g), ...hit.map((e) => h('div', { class: 'ep' },
      h('div', {}, h('span', { class: 'm' }, e.method), h('code', {}, e.path), ' ', h('span', { class: 'tag' }, AUTH[e.op['x-auth']])),
      h('div', {}, e.op.summary), e.op.description ? h('div', { class: 'muted' }, e.op.description) : null)));
  }
}
search.addEventListener('input', draw);
root.append(h('main', {},
  h('h1', {}, spec.info.title), h('p', { class: 'muted' }, spec.info.description),
  h('div', { class: 'card' }, h('b', {}, 'Authentication'), h('p', {}, 'Send your API key as ', h('code', {}, 'Authorization: Bearer ma_...'), '. Only the chat widget endpoints use the public site key instead. Workspace creation needs the admin key. Keys are limited to 600 calls a minute.'),
    h('p', {}, 'The same list as a file: ', h('a', { href: '/docs/openapi.json' }, 'openapi.json'), '. In JavaScript use the ', h('code', {}, '@easyhostnet/agent-client'), ' package.')),
  search, list));
draw();
})();
