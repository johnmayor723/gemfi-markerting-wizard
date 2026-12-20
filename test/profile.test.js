import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.ADMIN_KEY = 'test-admin-key';
process.env.QUEUE_NAME = 'test-' + process.pid; // each test process gets its own queue
process.env.ALLOW_PRIVATE_HOSTS = '1';
process.env.CRAWL_DELAY_MS = '0';
process.env.SKIP_SOCIAL_READ = '1';
const { migrate } = await import('../src/migrate.js');
const { createApp } = await import('../src/app.js');
const { startWorker } = await import('../src/worker.js');
const { pool } = await import('../src/db.js');
const { queue, connection } = await import('../src/queue.js');
const { config } = await import('../src/config.js');
const { extractFields, parsePage } = await import('../src/crawl/extract.js');

const page = (title, body, extra = '') => `<!doctype html><html><head><title>${title}</title>
<meta name="description" content="Acme Bakery bakes fresh bread and cakes in Lagos.">${extra}</head><body>${body}</body></html>`;
const SITE = {
  '/robots.txt': ['text/plain', 'User-agent: *\nDisallow: /private\n'],
  '/': ['text/html', page('Acme Bakery | Fresh bread in Lagos', `
    <nav><a href="/about">About</a> <a href="/contact">Contact</a> <a href="/private">Staff</a></nav>
    <h1>Fresh bread and custom cakes</h1><p>We bake sourdough, wedding cakes and party boxes every morning for homes and offices in Lagos Island.</p>
    <a href="https://www.instagram.com/acmebakery_ng/">Instagram</a> <a href="https://www.facebook.com/sharer/sharer.php?u=x">share</a>
    <a href="mailto:orders@acmebakery.example">Email</a>`,
    `<script type="application/ld+json">{"@type":"Bakery","name":"Acme Bakery","address":{"streetAddress":"12 Marina Rd","addressLocality":"Lagos","addressCountry":"NG"}}</script>`)],
  '/about': ['text/html', page('About Acme', '<p>Founded in 2015, Acme Bakery serves corporate clients who order breakfast boxes for meetings. Our sourdough uses a ten year old starter.</p>')],
  '/contact': ['text/html', page('Contact', '<p>Call us on 0803 123 4567 or +234 802 765 4321. Email hello@acmebakery.example. Deliveries within Lagos Island and Victoria Island.</p>')],
  '/private': ['text/html', page('Staff', '<p>secret staff rota password hunter2</p>')],
};

let server, siteServer, base, siteBase, worker, hits;
const call = async (path, { key, admin, method = 'GET', body } = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...(admin ? { 'x-admin-key': admin } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
};
const waitFor = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 100)); }
};

before(async () => {
  await migrate();
  hits = [];
  siteServer = http.createServer((req, res) => {
    hits.push(req.url);
    const hit = SITE[req.url.split('?')[0]];
    if (!hit) { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'content-type': hit[0] }); res.end(hit[1]);
  }).listen(0);
  siteBase = `http://127.0.0.1:${siteServer.address().port}`;
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  worker = startWorker();
});
after(async () => {
  await worker.close(); server.close(); siteServer.close();
  await queue.close(); await connection.quit(); await pool.end();
});

test('extractor finds emails, phones, socials and skips share links', () => {
  const p = parsePage(SITE['/'][1], 'http://x.test/');
  const f = extractFields([p, parsePage(SITE['/contact'][1], 'http://x.test/contact')], 'http://x.test');
  assert.equal(f.name.value, 'Acme Bakery');
  assert.equal(f.address.value, '12 Marina Rd, Lagos, NG');
  assert.ok(f.emails.some((e) => e.value === 'orders@acmebakery.example'));
  assert.ok(f.phones.some((x) => x.value.replace(/\D/g, '') === '08031234567'));
  assert.equal(f.socials.instagram.value, 'https://www.instagram.com/acmebakery_ng');
  assert.equal(f.socials.facebook, undefined);
});

test('profile builds from a site, respects robots.txt, keeps sources, and is searchable', async () => {
  const ws = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name: 'Profile Client' } });
  const key = ws.json.apiKey;
  const created = await call('/v1/profiles', { key, method: 'POST', body: { url: siteBase + '/' } });
  assert.equal(created.status, 202);
  const done = await waitFor(async () => {
    const r = await call(`/v1/profiles/${created.json.profile.id}`, { key });
    if (r.json.status === 'failed') throw new Error(r.json.error);
    return r.json.status === 'ready' ? r.json : null;
  });
  const p = done.profile;
  assert.equal(p.name.value, 'Acme Bakery');
  assert.equal(p.crawl.pages, 3);
  assert.ok(p.emails.length >= 2);
  assert.ok(p.phones.length >= 2);
  assert.ok(p.emails.every((e) => e.source.startsWith(siteBase)));
  assert.ok(!hits.includes('/private'), 'robots.txt disallowed page must not be fetched');
  assert.ok(p.crawl.skipped.some((s) => s.reason === 'robots.txt'));
  assert.equal(p.llm, false); // mock model returns no JSON, so the plain version is used
  assert.match(p.summary, /Acme Bakery/);

  const s = await call(`/v1/profiles/${created.json.profile.id}/search?q=${encodeURIComponent('who orders breakfast boxes for meetings')}`, { key });
  assert.equal(s.status, 200);
  assert.match(s.json.results[0].text, /breakfast boxes/);
  assert.ok(s.json.results[0].url.endsWith('/about'));

  const usage = await call('/v1/usage', { key });
  const tasks = usage.json.usage.map((u) => u.task);
  assert.ok(tasks.includes('embed') && tasks.includes('research'));

  // another client cannot read this profile or search it
  const other = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name: 'Other' } });
  assert.equal((await call(`/v1/profiles/${created.json.profile.id}`, { key: other.json.apiKey })).status, 404);
  assert.equal((await call(`/v1/profiles/${created.json.profile.id}/search?q=bread`, { key: other.json.apiKey })).status, 404);
});

test('private and non-http addresses are refused', async () => {
  const ws = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name: 'SSRF Client' } });
  config.crawl.allowPrivateHosts = false;
  try {
    for (const url of ['http://127.0.0.1:9/', 'http://localhost/', 'http://169.254.169.254/latest/meta-data', 'ftp://example.com/']) {
      const r = await call('/v1/profiles', { key: ws.json.apiKey, method: 'POST', body: { url } });
      assert.ok([400].includes(r.status), `${url} -> ${r.status}`);
    }
  } finally { config.crawl.allowPrivateHosts = true; }
});

test('unreachable site marks the profile failed with a reason', async () => {
  const ws = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name: 'Dead Site Client' } });
  const created = await call('/v1/profiles', { key: ws.json.apiKey, method: 'POST', body: { url: 'http://127.0.0.1:9/' } });
  const r = await waitFor(async () => {
    const x = await call(`/v1/profiles/${created.json.profile.id}`, { key: ws.json.apiKey });
    return x.json.status === 'failed' ? x.json : null;
  });
  assert.match(r.error, /no readable pages/);
});
