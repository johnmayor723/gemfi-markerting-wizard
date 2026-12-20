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
const { makeDedupe, jaroWinkler, normName } = await import('../src/leads/dedupe.js');

const html = (title, desc, body, ld = '') => `<!doctype html><html><head><title>${title}</title><meta name="description" content="${desc}">${ld}</head><body>${body}</body></html>`;
let siteServer, server, base, port, worker;

// One server plays every site; the loopback address in the Host header picks which one.
const sites = () => ({
  '127.0.0.1': { '/': html('Acme Bakery | Fresh bread in Lagos', 'Acme Bakery bakes fresh bread and cakes in Lagos.',
    '<p>We bake sourdough, wedding cakes and breakfast boxes for offices and event planners across Lagos Island.</p><a href="mailto:orders@acmebakery.example">Email</a>',
    '<script type="application/ld+json">{"@type":"Bakery","name":"Acme Bakery","address":{"addressLocality":"Lagos","addressCountry":"NG"}}</script>') },
  '127.0.0.2': { '/': html('Lagos Events Co', 'Wedding and corporate event planners in Lagos.',
    '<p>Lagos Events Co plans weddings and corporate events for offices in Lagos. We order cakes, catering and breakfast boxes for every event we run. Email info@lagosevents.example</p>') },
  '127.0.0.3': { '/': html('Lagos Events Company Ltd', 'Event planning.', '<p>Lagos Events Company Ltd plans parties. Email bookings@lagos-events-ltd.example</p>') },
  '127.0.0.4': { '/': html('Tyre Depot Kano', 'Car tyres and wheel alignment in Kano.',
    '<p>Tyre Depot sells car tyres, batteries and wheel alignment. Call 0803 555 1212 for prices in Kano.</p>') },
  '127.0.0.5': { '/': html('Blocked Caterers', 'Event catering in Lagos.', '<p>Blocked Caterers cater corporate events in Lagos. Email hello@blocked.example</p>') },
  '127.0.0.6': {},
  '127.0.0.9': { '/': html('Event vendors directory', 'Directory', `
    <a href="http://127.0.0.2:${port}/">Lagos Events Co</a> <a href="http://127.0.0.3:${port}/">Lagos Events Company Ltd</a>
    <a href="http://127.0.0.4:${port}/">Tyre Depot</a> <a href="http://127.0.0.5:${port}/">Blocked Caterers</a>
    <a href="http://127.0.0.6:${port}/">Gone Ltd</a> <a href="https://www.facebook.com/somepage">fb</a> <a href="/other">same host</a>`) },
});

const call = async (path, { key, admin, method = 'GET', body } = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...(admin ? { 'x-admin-key': admin } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
};
const waitFor = async (fn, ms = 20000) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 100)); }
};
const newClient = async (name) => {
  const ws = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name } });
  const key = ws.json.apiKey;
  const pr = await call('/v1/profiles', { key, method: 'POST', body: { url: `http://127.0.0.1:${port}/` } });
  await waitFor(async () => {
    const r = await call(`/v1/profiles/${pr.json.profile.id}`, { key });
    if (r.json.status === 'failed') throw new Error(r.json.error);
    return r.json.status === 'ready';
  });
  return { key, profileId: pr.json.profile.id };
};
const discover = async (c, sourcesBody) => {
  const d = await call('/v1/leads/discover', { key: c.key, method: 'POST', body: { profileId: c.profileId, icp: 'event planners and corporate offices in Lagos that order cakes and breakfast boxes', ...sourcesBody } });
  assert.equal(d.status, 202);
  return waitFor(async () => {
    const s = await call(`/v1/jobs/${d.json.jobId}`, { key: c.key });
    if (s.json.status === 'failed') throw new Error(s.json.error);
    return s.json.status === 'done' ? s.json.result : null;
  });
};

before(async () => {
  await migrate();
  // platform-wide entries outlive a test run, so clear them to keep runs independent
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: (await import('../src/config.js')).config.migrateUrl });
  await admin.connect(); await admin.query('delete from do_not_contact where workspace_id is null'); await admin.end();
  siteServer = http.createServer((req, res) => {
    const ip = (req.headers.host || '').split(':')[0];
    const page = sites()[ip]?.[req.url.split('?')[0]];
    if (!page) { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
  });
  await new Promise((r) => siteServer.listen(0, '0.0.0.0', r));
  port = siteServer.address().port;
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  worker = startWorker();
});
after(async () => {
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: (await import('../src/config.js')).config.migrateUrl });
  await admin.connect(); await admin.query("delete from do_not_contact where workspace_id is null and value='lagosevents.example'"); await admin.end();
  await worker.close(); server.close(); siteServer.close();
  await queue.close(); await connection.quit(); await pool.end();
});

test('name matching ignores company suffixes and catches near matches', () => {
  assert.equal(normName('Lagos Events Company Ltd'), 'lagos events');
  assert.ok(jaroWinkler('lagos events', normName('Lagos Events Co')) > 0.99);
  assert.ok(jaroWinkler('lagos events', 'tyre depot kano') < 0.7);
  const d = makeDedupe([{ name: 'Acme Ltd', domain: 'acme.com', emails: [{ value: 'a@acme.com' }], phones: [{ value: '+234 803 111 2222' }] }]);
  assert.equal(d.check({ name: 'X', domain: 'acme.com', emails: [], phones: [] }), 'same domain');
  assert.equal(d.check({ name: 'Y', domain: 'y.com', emails: [{ value: 'A@acme.com' }], phones: [] }), 'same email');
  assert.equal(d.check({ name: 'Z', domain: 'z.com', emails: [], phones: [{ value: '0803 111 2222' }] }), 'same phone');
  assert.equal(d.check({ name: 'Fresh Name', domain: 'f.com', emails: [], phones: [] }), null);
});

test('discovery from a directory: dedupes, suppresses, scores and ranks', async () => {
  const a = await newClient('Lead Client A');
  const dnc = await call('/v1/dnc', { key: a.key, method: 'POST', body: { kind: 'domain', value: 'blocked.example', reason: 'asked not to be contacted' } });
  assert.equal(dnc.status, 201);

  const stats = await discover(a, { sources: { directories: [`http://127.0.0.9:${port}/`] } });
  assert.equal(stats.candidates, 5);           // facebook and same-host links ignored
  assert.equal(stats.created, 3);              // events, tyre, suppressed caterers
  assert.equal(stats.unreachable, 1);
  assert.equal(stats.suppressed, 1);
  assert.ok(stats.duplicates.some((d) => d.reason === 'similar name'));

  const list = await call(`/v1/leads?profileId=${a.profileId}`, { key: a.key });
  const byName = Object.fromEntries(list.json.leads.map((l) => [l.name, l]));
  const events = byName['Lagos Events Co'], tyre = byName['Tyre Depot Kano'], blocked = byName['Blocked Caterers'];
  assert.ok(events && tyre && blocked);
  assert.ok(events.score > tyre.score + 15, `events ${events.score} vs tyre ${tyre.score}`);
  assert.equal(list.json.leads[0].name, 'Lagos Events Co', 'highest score first');
  assert.equal(blocked.status, 'suppressed');
  assert.equal(blocked.score, null);
  assert.match(blocked.suppressed_by, /blocked\.example/);
  assert.ok(events.score_detail.parts.semantic && events.score_detail.parts.reachable.value === 1);
  assert.equal(events.source, 'directory');
  assert.ok(events.source_url.includes('127.0.0.9'));
  assert.ok(events.emails[0].source.includes('127.0.0.2'));

  // running the same discovery again adds nothing
  const again = await discover(a, { sources: { directories: [`http://127.0.0.9:${port}/`] } });
  assert.equal(again.created, 0);

  // rating leads gives the relevance rate used for the phase gate
  await call(`/v1/leads/${events.id}`, { key: a.key, method: 'PATCH', body: { status: 'approved' } });
  await call(`/v1/leads/${tyre.id}`, { key: a.key, method: 'PATCH', body: { status: 'rejected' } });
  assert.equal((await call(`/v1/leads/${blocked.id}`, { key: a.key, method: 'PATCH', body: { status: 'approved' } })).status, 404);
  const st = await call(`/v1/leads/stats?profileId=${a.profileId}`, { key: a.key });
  assert.equal(st.json.relevanceRate, 0.5);
  assert.equal(st.json.suppressed, 1);
});

test('client do-not-contact entries stay private; admin entries apply to everyone', async () => {
  // admin blocks the events company everywhere
  const g = await call('/v1/admin/dnc', { admin: 'test-admin-key', method: 'POST', body: { kind: 'domain', value: 'lagosevents.example' } });
  assert.equal(g.status, 201);
  assert.equal((await call('/v1/admin/dnc', { method: 'POST', body: { kind: 'domain', value: 'x.example' } })).status, 401);

  const b = await newClient('Lead Client B');
  const stats = await discover(b, { sources: { urls: [`http://127.0.0.2:${port}/`, `http://127.0.0.5:${port}/`, `http://127.0.0.2:${port}/about`] } });
  assert.equal(stats.suppressed, 1);
  assert.ok(stats.duplicates.some((d) => d.reason === 'same domain'));
  const list = await call(`/v1/leads?profileId=${b.profileId}`, { key: b.key });
  const by = Object.fromEntries(list.json.leads.map((l) => [l.name, l]));
  assert.equal(by['Lagos Events Co'].status, 'suppressed');   // global entry
  assert.equal(by['Blocked Caterers'].status, 'new');         // client A's entry is A's alone
  const entries = await call('/v1/dnc', { key: b.key });
  assert.ok(entries.json.entries.some((e) => e.global && e.value === 'lagosevents.example'));
  assert.ok(!entries.json.entries.some((e) => e.value === 'blocked.example'));
  // a client cannot delete a global entry
  const gid = entries.json.entries.find((e) => e.global).id;
  assert.equal((await call(`/v1/dnc/${gid}`, { key: b.key, method: 'DELETE' })).status, 404);
});

test('leads are isolated per client and search source reports when not configured', async () => {
  const c = await newClient('Lead Client C');
  const stats = await discover(c, { sources: { searchQueries: ['event planners lagos'] } });
  assert.equal(stats.created, 0);
  assert.ok(stats.warnings.some((w) => /not configured/.test(w)));
  const d = await newClient('Lead Client D');
  assert.equal((await call(`/v1/leads?profileId=${c.profileId}`, { key: d.key })).json.leads.length, 0);
});
