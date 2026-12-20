import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { JSDOM } from 'jsdom';

process.env.ADMIN_KEY = 'test-admin-key';
process.env.QUEUE_NAME = 'test-' + process.pid;
const { migrate } = await import('../src/migrate.js');
const { createApp } = await import('../src/app.js');
const { pool } = await import('../src/db.js');
const { config, productionProblems } = await import('../src/config.js');
const { queue, connection } = await import('../src/queue.js');
const { ROUTES } = await import('../src/docs/track.js');
const { DOCS, openapi } = await import('../src/docs/routes.js');
const { buildReport, format, collect } = await import('../scripts/pilot-report.js');
const { createClient } = await import('../packages/client/index.js');

let admin, server, base;
const call = async (path, { key, admin: adm, method = 'GET', body } = {}) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...(adm ? { 'x-admin-key': adm } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null), headers: r.headers };
};
before(async () => {
  await migrate();
  admin = new pg.Client({ connectionString: config.migrateUrl }); await admin.connect();
  server = createApp().listen(0); base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await admin.end(); server.close(); await queue.close(); await connection.quit(); await pool.end(); });
const newClient = async (name) => { const r = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name } }); return { key: r.json.apiKey, ws: r.json.workspace.id }; };

test('the API reference lists every route the server has, and nothing it does not', async () => {
  const real = [...ROUTES].sort(), doc = Object.keys(DOCS).sort();
  assert.deepEqual(real.filter((r) => !DOCS[r]), [], 'routes missing from the reference');
  assert.deepEqual(doc.filter((r) => !ROUTES.has(r)), [], 'reference entries with no route');
  const spec = (await call('/docs/openapi.json')).json;
  assert.equal(spec.openapi, '3.0.3');
  assert.deepEqual(spec.paths['/v1/profiles/{id}'].get.parameters.map((p) => p.name), ['id']);
  assert.deepEqual(spec.paths['/v1/profiles'].get.security, [{ apiKey: [] }]);
  assert.deepEqual(spec.paths['/v1/workspaces'].post.security, [{ adminKey: [] }]);
  assert.equal(Object.keys(spec.paths).length > 50, true);
  assert.equal(openapi().info.title, 'Marketing Agent API');
});

test('pages: dashboard and docs are served with a strict policy and only their own files', async () => {
  for (const p of ['/app', '/docs']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200);
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/); assert.match(csp, /frame-ancestors 'none'/); assert.ok(!/unsafe-inline/.test(csp));
    assert.ok(!/<script>[^<]/.test(await r.text()), 'no inline script');
  }
  assert.equal((await fetch(`${base}/app/app.js`)).status, 200);
  assert.equal((await fetch(`${base}/app/app.css`)).headers.get('content-type').startsWith('text/css'), true);
  assert.equal((await fetch(`${base}/app/secrets.env`)).status, 404);
  assert.equal((await fetch(`${base}/app/..%2Fconfig.js`)).status, 404);
});

test('health, production safety checks and the per-key rate limit', async () => {
  const h = await call('/health/ready');
  assert.equal(h.status, 200); assert.deepEqual(h.json, { ok: true, db: true, redis: true });
  // development defaults are refused in production
  const bad = productionProblems(config, {});
  assert.ok(bad.length >= 4, bad.join(' | '));
  const good = productionProblems({ ...config, adminKey: 'k'.repeat(10) + 'Zq8vN2xLpW4tYb6RmC0sHa', databaseUrl: 'postgres://agent_app:Xr9fKq2LmZ8@db/agent', crawl: { ...config.crawl, allowPrivateHosts: false },
    mail: { ...config.mail, secretKey: 'Tq7LmZp2Xr9fKq2LmZ8vN2xLpW4tYb6RmC0sHa1', publicUrl: 'https://agent.example.com' } }, { CRAWL_CONTACT: 'ops@example.com' });
  assert.deepEqual(good, []);
  const run = spawnSync(process.execPath, ['src/server.js'], { env: { ...process.env, NODE_ENV: 'production', ADMIN_KEY: 'x', PORT: '0' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 1); assert.match(run.stderr, /Refusing to start/); assert.match(run.stderr, /ADMIN_KEY/);

  const a = await newClient('Limit A'), b = await newClient('Limit B');
  const keep = config.apiRatePerMin; config.apiRatePerMin = 3;
  try {
    const codes = []; for (let i = 0; i < 5; i++) codes.push((await call('/v1/workspace', { key: a.key })).status);
    assert.deepEqual(codes, [200, 200, 200, 429, 429]);
    assert.equal((await call('/v1/workspace', { key: b.key })).status, 200, 'another key is not affected');
  } finally { config.apiRatePerMin = keep; }
});

test('the owner can rate a profile; the list shows names and ratings', async () => {
  const c = await newClient('Rating Co');
  const mk = async (status, name) => (await admin.query("insert into business_profiles(workspace_id, source_url, status, profile) values ($1,'http://x.example',$2,$3) returning id", [c.ws, status, JSON.stringify({ name: { value: name } })])).rows[0].id;
  const ready = await mk('ready', 'Acme'), building = await mk('building', 'Later');
  assert.equal((await call(`/v1/profiles/${ready}/rating`, { key: c.key, method: 'PATCH', body: { rating: 4, note: 'missed our cakes' } })).json.rating, 4);
  assert.equal((await call(`/v1/profiles/${ready}/rating`, { key: c.key, method: 'PATCH', body: { rating: 6 } })).status, 400);
  assert.equal((await call(`/v1/profiles/${building}/rating`, { key: c.key, method: 'PATCH', body: { rating: 3 } })).status, 404);
  const list = (await call('/v1/profiles', { key: c.key })).json.profiles;
  assert.equal(list.find((p) => p.id === ready).rating, 4); assert.equal(list.find((p) => p.id === ready).name, 'Acme');
  const one = (await call(`/v1/profiles/${ready}`, { key: c.key })).json; assert.equal(one.rating_note, 'missed our cakes');
});

test('pilot scorecard: waiting without data, pass and fail against the gates', async () => {
  const empty = { profiles: [], leads: [], drafts: [], send: [], replies: [], social: { posted: 0, waiting_for_you: 0, pending: 0, failed: 0, approvedUneditedRate: null }, chat: {}, usage: { usage: [] } };
  const r0 = buildReport(empty);
  assert.deepEqual(r0.gates.map((g) => g.status), ['waiting', 'waiting', 'waiting', 'waiting']); assert.equal(r0.ok, false);
  const data = (o = {}) => ({ ...empty, profiles: Array.from({ length: 5 }, () => ({ rating: 4 })), leads: [{ approved: 16, ratedCount: 20 }], drafts: [{ approved_unedited: 10, decided: 20 }],
    send: [{ counts: { sent: 210, bounced: 2, dry_run: 50 } }], replies: [{ category: 'interested' }, { category: 'interested' }, { category: 'question' }], usage: { usage: [{ cost_usd: 1.5 }] }, ...o });
  const ok = buildReport(data()); assert.equal(ok.ok, true, JSON.stringify(ok.gates));
  assert.match(ok.gates[3].detail, /210 sent \(\+50 dry-run, not counted\)/);
  assert.match(format(ok), /All gates pass/); assert.match(format(ok), /interested 2, question 1/); assert.match(format(ok), /\$1\.50/);
  assert.equal(buildReport(data({ leads: [{ approved: 10, ratedCount: 20 }] })).gates[1].status, 'fail');
  assert.equal(buildReport(data({ send: [{ counts: { sent: 200, bounced: 10 } }] })).gates[3].status, 'fail', 'bounces over 2%');
  assert.equal(buildReport(data({ send: [{ counts: { sent: 100 } }] })).gates[3].status, 'waiting', 'under 200 real emails');
  assert.equal(buildReport(data({ send: [{ counts: { sent: 300, complained: 1 } }] })).gates[3].status, 'fail', 'a complaint above 0.1%');
  assert.equal(buildReport(data({ profiles: Array.from({ length: 5 }, () => ({ rating: 3 })) })).gates[0].status, 'fail');
  // and against a live server through the client package
  const c = await newClient('Pilot Co');
  const live = buildReport(await collect(createClient({ apiKey: c.key, baseUrl: base })));
  assert.equal(live.ok, false); assert.ok(live.gates.every((g) => g.status === 'waiting'));
});

test('dashboard: sign in, see numbers, and nothing from the data can run as code', async () => {
  const c = await newClient('Dash <b>Co</b>');
  const evil = '<img src=x onerror="window.pwned=1">';
  const prof = (await admin.query("insert into business_profiles(workspace_id, source_url, status, profile) values ($1,'http://evil.example','ready',$2) returning id", [c.ws, JSON.stringify({ name: { value: evil }, summary: evil, offerings: [evil] })])).rows[0].id;
  await admin.query("insert into leads(workspace_id,profile_id,name,domain,url,source,score) values ($1,$2,$3,'lead.example','http://lead.example','seed',70)", [c.ws, prof, evil]);
  const html = await (await fetch(`${base}/app`)).text();
  const src = await (await fetch(`${base}/app/app.js`)).text();
  const dom = new JSDOM(html, { url: base + '/app', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.fetch = (u, o) => fetch(new URL(u, base), o);
  w.navigator.clipboard = { writeText: async () => {} };
  w.eval(src);
  const until = async (f, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out: ' + w.document.body.textContent.slice(0, 200)); };
  const q = (s) => w.document.querySelector(s);
  await until(() => q('input[aria-label="API key"]'));
  // a wrong key is refused
  q('input[aria-label="API key"]').value = 'ma_wrong'; q('form').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await until(() => q('#toast')?.textContent.includes('not accepted'));
  assert.ok(q('input[aria-label="API key"]'), 'still on the sign-in page');
  q('input[aria-label="API key"]').value = c.key; q('form').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await until(() => q('h1')?.textContent === 'Dash <b>Co</b>');
  assert.equal(q('h1 b'), null, 'the workspace name is text, not markup');
  assert.ok([...w.document.querySelectorAll('.card')].some((x) => x.textContent.includes('Lead relevance')));
  assert.ok(w.sessionStorage.getItem('ma_key'));
  for (const page of ['business', 'leads', 'drafts', 'sending', 'social', 'chat', 'usage']) {
    w.location.hash = '#' + page;
    await until(() => q('nav a.on')?.getAttribute('href') === '#' + page && q('main h1'));
    assert.equal(q('main h1').textContent.length > 0, true, page);
    assert.equal(w.document.querySelector('img'), null, `no element built from data on ${page}`);
  }
  assert.equal(w.pwned, undefined);
  w.location.hash = '#leads'; await until(() => q('table')?.textContent.includes(evil)); // shown as plain text, never built into an element
  w.location.hash = '#business'; await until(() => [...w.document.querySelectorAll('p')].some((p) => p.textContent.includes('onerror')));
  // add a sending domain from the form, then see its DNS records
  w.location.hash = '#sending'; await until(() => q('input[aria-label="domain"]'));
  q('input[aria-label="domain"]').value = 'mail.dash.example'; q('input[aria-label="fromEmail"]').value = 'hi@mail.dash.example'; q('input[aria-label="fromName"]').value = 'Dash'; q('input[aria-label="postalAddress"]').value = '1 Marina Road, Lagos, Nigeria';
  [...w.document.querySelectorAll('button')].find((b) => b.textContent === 'Add domain').click();
  await until(() => w.document.body.textContent.includes('Add these DNS records'));
  assert.ok([...w.document.querySelectorAll('pre')].some((p) => p.textContent.includes('v=spf1')));
  // sign out
  [...w.document.querySelectorAll('button')].find((b) => b.textContent === 'Sign out').click();
  await until(() => q('input[aria-label="API key"]')); assert.equal(w.sessionStorage.getItem('ma_key'), null);
  w.close();
});

test('docs page renders from the same file and can be searched', async () => {
  const html = await (await fetch(`${base}/docs`)).text();
  const src = await (await fetch(`${base}/app/docs.js`)).text();
  const dom = new JSDOM(html, { url: base + '/docs', runScripts: 'outside-only' });
  const w = dom.window; w.fetch = (u, o) => fetch(new URL(u, base), o); w.eval(src);
  const until = async (f) => { const t = Date.now(); while (Date.now() - t < 4000) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out'); };
  await until(() => w.document.querySelectorAll('.ep').length > 50);
  const s = w.document.querySelector('input[aria-label="Search"]'); s.value = 'rotate'; s.dispatchEvent(new w.Event('input'));
  await until(() => w.document.querySelectorAll('.ep').length === 1);
  assert.match(w.document.querySelector('.ep').textContent, /rotate-key/);
  w.close();
});
