import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';

process.env.ADMIN_KEY = 'test-admin-key';
process.env.QUEUE_NAME = 'test-' + process.pid;
process.env.ALLOW_PRIVATE_HOSTS = '1';
process.env.CRAWL_DELAY_MS = '0';
process.env.SKIP_SOCIAL_READ = '1';
process.env.PUBLIC_URL = 'https://agent.example';
const { migrate } = await import('../src/migrate.js');
const { createApp } = await import('../src/app.js');
const { startWorker } = await import('../src/worker.js');
const { pool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { queue, connection } = await import('../src/queue.js');
const { setTransport } = await import('../src/mail/transport.js');
const { setResolver } = await import('../src/routes/sending.js');
const { sendTick, healthVerdict } = await import('../src/mail/send.js');
const { dailyCap, inWindow, allowedByNow } = await import('../src/mail/limits.js');
const { encrypt, decrypt, makeUnsubToken, readUnsubToken } = await import('../src/mail/crypto.js');
const { ruleCategory, freshText } = await import('../src/mail/classify.js');
const { verifyDomain, dnsRecords } = await import('../src/mail/dns.js');
const { pollMailboxes } = await import('../src/mail/poller.js');
const { providers } = await import('../src/router/providers.js');

const WED_1630 = new Date('2026-12-23T15:30:00Z');   // 16:30 in Lagos, a Wednesday
const WED_0800 = new Date('2026-12-23T07:00:00Z');   // 08:00 in Lagos
const SAT = new Date('2026-12-26T10:00:00Z');

let siteServer, server, base, port, worker, admin, sent;
const fakeTransport = { async sendMail(m) { if (fakeTransport.fail) throw fakeTransport.fail; sent.push(m); return { accepted: [m.to] }; } };
const resolverFrom = (records) => ({ txt: async (name) => records.filter((r) => r.name === name).map((r) => r.value) });

const call = async (path, { key, admin: a, method = 'GET', body, raw } = {}) => {
  const r = await fetch(base + path, { method, headers: { ...(raw ? {} : { 'content-type': 'application/json' }), ...(key ? { authorization: `Bearer ${key}` } : {}), ...(a ? { 'x-admin-key': a } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json };
};
const waitFor = async (fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 100)); } };

const SITES = {
  '127.0.0.1': '<html><head><title>Acme Bakery</title><meta name="description" content="Acme Bakery bakes fresh bread and cakes in Lagos."></head><body><p>We bake sourdough, wedding cakes and breakfast boxes for offices and event planners across Lagos Island.</p></body></html>',
  '127.0.0.2': '<html><head><title>Mail Events Co</title><meta name="description" content="Wedding and corporate event planners in Lagos."></head><body><p>Mail Events Co plans weddings and corporate events for offices in Lagos. We order cakes and breakfast boxes for every event. Email info@maileventsco.example</p></body></html>',
};

before(async () => {
  await migrate();
  admin = new pg.Client({ connectionString: config.migrateUrl });
  await admin.connect();
  await admin.query("update messages set status='blocked' where status='queued'");
  await admin.query("delete from do_not_contact where workspace_id is null and value like '%.example' and reason in ('hard bounce','unsubscribed by link','asked to stop by reply','spam complaint')");
  siteServer = http.createServer((req, res) => {
    const page = req.url === '/' ? SITES[(req.headers.host || '').split(':')[0]] : null;
    if (!page) { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
  });
  await new Promise((r) => siteServer.listen(0, '0.0.0.0', r));
  port = siteServer.address().port;
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  worker = startWorker();
  setTransport(fakeTransport);
});
after(async () => {
  await admin.query("update messages set status='blocked' where status='queued'");
  setTransport(null); setResolver(undefined);
  await admin.end(); await worker.close(); server.close(); siteServer.close(); await queue.close(); await connection.quit(); await pool.end();
});

const newWs = async (name) => (await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name } })).json.apiKey;
const addDomain = async (key, domain, extra = {}) => {
  const r = await call('/v1/sending-domains', { key, method: 'POST', body: { domain, fromEmail: `hello@${domain}`, fromName: 'Acme Bakery', postalAddress: '12 Marina Road, Lagos Island, Lagos, Nigeria', ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
};
const verify = async (key, d) => { setResolver(resolverFrom(d.records)); const v = await call(`/v1/sending-domains/${d.id}/verify`, { key, method: 'POST' }); setResolver(undefined); return v; };

// Inserts leads, approved drafts and queued/finished messages directly, for volume tests.
async function seed(key, domain, specs) {
  const ws = (await call('/v1/workspace', { key })).json.id;
  const prof = (await admin.query("insert into business_profiles(workspace_id, source_url, status, profile) values ($1,'http://seed.example','ready','{}') returning id", [ws])).rows[0].id;
  const out = [];
  for (const [i, s] of specs.entries()) {
    const email = s.email || `p${i}-${crypto.randomUUID().slice(0, 6)}@seed.example`;
    const lead = (await admin.query("insert into leads(workspace_id,profile_id,name,domain,url,emails,source,score) values ($1,$2,$3,$4,'http://x.example',$5,'seed',50) returning id",
      [ws, prof, `Seed ${i}`, `seed${i}-${crypto.randomUUID().slice(0, 6)}.example`, JSON.stringify([{ value: email, source: 'x' }])])).rows[0].id;
    const draft = (await admin.query("insert into drafts(workspace_id,profile_id,lead_id,channel,subject,body,original_subject,original_body,generator,status) values ($1,$2,$3,'email','Subj','Body Acme Bakery','Subj','Body Acme Bakery','template','approved') returning id", [ws, prof, lead])).rows[0].id;
    const id = crypto.randomUUID();
    const status = s.status || 'queued';
    await admin.query("insert into messages(id,workspace_id,draft_id,lead_id,domain_id,to_email,subject,body_text,message_id,unsub_token,status,sent_at) values ($1,$2,$3,$4,$5,$6,'Subj','Body',$7,'t',$8,$9)",
      [id, ws, draft, lead, domain.id, email, `m_${id}@${domain.domain}`, status, ['sent', 'bounced', 'complained', 'dry_run'].includes(status) ? new Date() : null]);
    out.push({ id, email, leadId: lead, messageId: `m_${id}@${domain.domain}` });
  }
  return { ws, profileId: prof, rows: out };
}
// Other tests leave queued mail on their own domains; park it so one test's tick can't send another's.
const quiet = () => admin.query("update messages set status='blocked' where status='queued'");
const setWarm = (domainId) => admin.query("update sending_domains set warmup_start='2026-01-01' where id=$1", [domainId]);
const statusCounts = async (domainId) => Object.fromEntries((await admin.query('select status, count(*)::int n from messages where domain_id=$1 group by 1', [domainId])).rows.map((r) => [r.status, r.n]));

test('limits: warm-up ramp, sending window, spreading', () => {
  const d = (days, max = 100) => ({ warmup_start: new Date(Date.now() - days * 86_400_000), daily_cap_max: max });
  assert.equal(dailyCap(d(0)), 10); assert.equal(dailyCap(d(8)), 20); assert.equal(dailyCap(d(15)), 40);
  assert.equal(dailyCap(d(22)), 80); assert.equal(dailyCap(d(40)), 100); assert.equal(dailyCap(d(40, 30)), 30);
  assert.ok(inWindow(WED_1630, 'Africa/Lagos', 8, 17));
  assert.ok(!inWindow(new Date('2026-12-23T16:30:00Z'), 'Africa/Lagos', 8, 17), '17:30 local is outside');
  assert.ok(!inWindow(SAT, 'Africa/Lagos', 8, 17));
  assert.equal(allowedByNow(10, WED_0800, 'Africa/Lagos', 8, 17), 1);
  assert.equal(allowedByNow(10, WED_1630, 'Africa/Lagos', 8, 17), 10);
});

test('crypto, unsubscribe tokens, reply rules, health rules, DNS checks', async () => {
  assert.equal(decrypt(encrypt('secret key')), 'secret key');
  const t = makeUnsubToken('abc.def');
  assert.equal(readUnsubToken(t), 'abc.def');
  assert.equal(readUnsubToken(t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(readUnsubToken('garbage'), null);

  assert.equal(ruleCategory('Please remove me from this list').category, 'unsubscribe');
  assert.equal(ruleCategory('Not interested, thanks').category, 'not_interested');
  assert.equal(ruleCategory('Interested! Send pricing please').category, 'interested');
  assert.equal(ruleCategory('Not now, try next quarter').category, 'not_now');
  assert.equal(ruleCategory('I am out of office until Monday').category, 'auto_reply');
  assert.equal(ruleCategory('Who else uses this?').category, 'question');
  assert.equal(ruleCategory('Ok'), null);
  assert.equal(ruleCategory('Thanks!\n\nOn Mon, 1 Dec 2026, Acme wrote:\n> Interested? Send pricing'), null, 'quoted text is ignored');
  assert.equal(freshText('Hello\n> quoted'), 'Hello');

  assert.equal(healthVerdict({ sample: 10, bounces: 1, complaints: 0 }), null);
  assert.match(healthVerdict({ sample: 10, bounces: 3, complaints: 0 }), /3 bounces/);
  assert.match(healthVerdict({ sample: 100, bounces: 3, complaints: 0 }), /3\.0%/);
  assert.equal(healthVerdict({ sample: 200, bounces: 4, complaints: 0 }), null);
  assert.match(healthVerdict({ sample: 5, bounces: 0, complaints: 1 }), /complaint/);

  const dom = { domain: 'x.example', dkim_selector: 'ma202612', dkim_public: 'AAAA' };
  const recs = dnsRecords(dom);
  assert.equal((await verifyDomain(dom, resolverFrom(recs))).ok, true);
  const noDkim = await verifyDomain(dom, resolverFrom(recs.filter((r) => r.purpose !== 'DKIM')));
  assert.equal(noDkim.ok, false); assert.equal(noDkim.checks.dkim.ok, false); assert.equal(noDkim.checks.dmarc.ok, true);
  const wrongKey = await verifyDomain(dom, resolverFrom(recs.map((r) => r.purpose === 'DKIM' ? { ...r, value: 'v=DKIM1; k=rsa; p=BBBB' } : r)));
  assert.equal(wrongKey.checks.dkim.ok, false, 'a record with someone else\'s key does not prove control');
});

test('domain setup, verification, end-to-end send with footer, DKIM and one-click unsubscribe', async () => {
  const key = await newWs('Sender A');
  assert.equal((await call('/v1/sending-domains', { key, method: 'POST', body: { domain: 'bakery-mail.example', fromEmail: 'hello@other.example', fromName: 'A', postalAddress: '12 Marina Road, Lagos' } })).status, 400);
  const d = await addDomain(key, 'bakery-mail.example');
  assert.equal((await call('/v1/sending-domains', { key, method: 'POST', body: { domain: 'bakery-mail.example', fromEmail: 'hello@bakery-mail.example', fromName: 'A', postalAddress: '12 Marina Road, Lagos' } })).status, 409);
  assert.equal(d.status, 'pending');
  assert.deepEqual(d.records.map((r) => r.purpose), ['SPF', 'DKIM', 'DMARC']);
  assert.ok(!JSON.stringify(d).includes('dkim_private'), 'private key is never returned');
  assert.ok(!JSON.stringify(d).includes('BEGIN PRIVATE'));
  setResolver(resolverFrom([]));
  assert.equal((await call(`/v1/sending-domains/${d.id}/verify`, { key, method: 'POST' })).json.ok, false);
  setResolver(undefined);

  // profile -> lead -> draft -> approve
  const pr = await call('/v1/profiles', { key, method: 'POST', body: { url: `http://127.0.0.1:${port}/` } });
  const profileId = pr.json.profile.id;
  await waitFor(async () => (await call(`/v1/profiles/${profileId}`, { key })).json.status === 'ready');
  const disc = await call('/v1/leads/discover', { key, method: 'POST', body: { profileId, icp: 'event planners in Lagos', sources: { urls: [`http://127.0.0.2:${port}/`] } } });
  await waitFor(async () => (await call(`/v1/jobs/${disc.json.jobId}`, { key })).json.status === 'done');
  const lead = (await call(`/v1/leads?profileId=${profileId}`, { key })).json.leads[0];
  const g = await call('/v1/drafts/generate', { key, method: 'POST', body: { profileId, leadIds: [lead.id] } });
  await waitFor(async () => (await call(`/v1/jobs/${g.json.jobId}`, { key })).json.status === 'done');
  const draft = (await call(`/v1/drafts?profileId=${profileId}`, { key })).json.drafts[0];
  assert.equal((await call(`/v1/drafts/${draft.id}/approve`, { key, method: 'POST' })).status, 200);

  // no verified domain yet: nothing can be queued
  assert.equal((await call('/v1/send', { key, method: 'POST', body: { profileId } })).json.error, 'no_verified_domain');
  const v = await verify(key, d);
  assert.equal(v.json.ok, true); assert.equal(v.json.status, 'verified');

  const q = await call('/v1/send', { key, method: 'POST', body: { profileId } });
  assert.equal(q.json.queued, 1);
  assert.equal((await call('/v1/send', { key, method: 'POST', body: { profileId } })).json.queued, 0, 'same draft is never queued twice');

  sent = [];
  await setWarm(d.id);
  await sendTick({ now: SAT });
  assert.equal(sent.length, 0, 'nothing goes out on a Saturday');
  await sendTick({ now: WED_1630 });
  assert.equal(sent.length, 1);
  const m = sent[0];
  assert.equal(m.to, 'info@maileventsco.example');
  assert.equal(m.from, '"Acme Bakery" <hello@bakery-mail.example>');
  assert.match(m.messageId, /^<m_[0-9a-f-]{36}@bakery-mail\.example>$/);
  assert.match(m.body_text ?? m.text, /12 Marina Road, Lagos Island/);
  const link = m.text.match(/https:\/\/agent\.example\/u\/(\S+)/);
  assert.ok(link, 'footer has the unsubscribe link');
  assert.equal(m.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.ok(m.headers['List-Unsubscribe'].includes(link[0]));
  assert.equal(m.dkim.domainName, 'bakery-mail.example');
  assert.match(m.dkim.privateKey, /BEGIN PRIVATE KEY/);

  const msgs = (await call('/v1/messages', { key })).json.messages;
  assert.equal(msgs[0].status, 'sent');

  // the unsubscribe page: GET only asks, POST does it, bad tokens are refused
  const path = `/u/${link[1]}`;
  const get = await call(path);
  assert.equal(get.status, 200); assert.match(get.json, /Unsubscribe/);
  assert.equal((await admin.query("select 1 from do_not_contact where value='info@maileventsco.example'")).rowCount, 0, 'a page view alone does not unsubscribe');
  assert.equal((await call(path.slice(0, -2) + 'xx')).status, 404);
  const post = await call(path, { method: 'POST', raw: 'List-Unsubscribe=One-Click' });
  assert.equal(post.status, 200); assert.match(post.json, /unsubscribed/);
  assert.equal((await admin.query("select 1 from do_not_contact where workspace_id is null and value='info@maileventsco.example'")).rowCount, 1);
  assert.equal((await call(`/v1/leads/${lead.id}`, { key })).json.status, 'suppressed');

  // another client holding the same prospect is covered too
  const key2 = await newWs('Sender B');
  const ws2 = (await call('/v1/workspace', { key: key2 })).json.id;
  const prof2 = (await admin.query("insert into business_profiles(workspace_id, source_url, status, profile) values ($1,'http://s.example','ready','{}') returning id", [ws2])).rows[0].id;
  const l2 = (await admin.query("insert into leads(workspace_id,profile_id,name,domain,url,emails,source) values ($1,$2,'Same Co','sameco.example','http://sameco.example','[{\"value\":\"info@maileventsco.example\"}]','seed') returning id", [ws2, prof2])).rows[0].id;
  await pool.query("select apply_global_dnc('email','info@maileventsco.example')");
  assert.equal((await admin.query('select status from leads where id=$1', [l2])).rows[0].status, 'suppressed');
});

test('daily cap, weekends, spreading across the window, and dry-run mode', async () => {
  const key = await newWs('Cap Client');
  const d = await addDomain(key, 'cap-mail.example', { dailyCapMax: 3 });
  await verify(key, d); await setWarm(d.id);
  await seed(key, d, Array.from({ length: 6 }, () => ({})));
  sent = [];
  for (let i = 0; i < 6; i++) await sendTick({ now: WED_1630 });
  assert.equal(sent.filter((m) => m.from.includes('cap-mail.example')).length, 3);
  assert.deepEqual(await statusCounts(d.id), { sent: 3, queued: 3 });
  await sendTick({ now: SAT });
  assert.equal((await statusCounts(d.id)).queued, 3, 'weekend: nothing sent');

  const d2 = await addDomain(key, 'spread-mail.example', { dailyCapMax: 10 });
  await verify(key, d2); await setWarm(d2.id);
  await seed(key, d2, Array.from({ length: 4 }, () => ({})));
  for (let i = 0; i < 4; i++) await sendTick({ now: WED_0800 });
  assert.equal((await statusCounts(d2.id)).sent, 1, 'at 08:00 only the first of the day may go');

  const d3 = await addDomain(key, 'dry-mail.example');
  await verify(key, d3); await setWarm(d3.id);
  await seed(key, d3, [{}]);
  await sendTick({ now: WED_1630, transport: null });
  assert.deepEqual(await statusCounts(d3.id), { dry_run: 1 }, 'no mail service configured: nothing is sent, and it says so');
});

test('a final do-not-contact check, bounces, retries and automatic pausing', async () => {
  await quiet();
  const key = await newWs('Safety Client');
  const d = await addDomain(key, 'safe-mail.example');
  await verify(key, d); await setWarm(d.id);

  // do-not-contact added after queueing: blocked right before sending
  const s1 = await seed(key, d, [{ email: 'late-dnc@seed.example' }]);
  await call('/v1/dnc', { key, method: 'POST', body: { kind: 'email', value: 'late-dnc@seed.example' } });
  sent = [];
  await sendTick({ now: WED_1630 });
  assert.equal(sent.length, 0);
  assert.equal((await admin.query('select status from messages where id=$1', [s1.rows[0].id])).rows[0].status, 'blocked');

  // the mail server says the address does not exist: bounced, and never mailed again by anyone
  const s2 = await seed(key, d, [{ email: 'nobody@seed.example' }]);
  fakeTransport.fail = Object.assign(new Error('550 5.1.1 user unknown'), { responseCode: 550, response: '550 5.1.1 user unknown' });
  await sendTick({ now: WED_1630 });
  assert.equal((await admin.query('select status from messages where id=$1', [s2.rows[0].id])).rows[0].status, 'bounced');
  assert.equal((await admin.query("select 1 from do_not_contact where workspace_id is null and value='nobody@seed.example' and reason='hard bounce'")).rowCount, 1);
  assert.equal((await admin.query('select status from leads where id=$1', [s2.rows[0].leadId])).rows[0].status, 'suppressed');

  // a temporary failure is retried later, then given up on after three tries
  const s3 = await seed(key, d, [{ email: 'flaky@seed.example' }]);
  const T0 = new Date('2026-12-23T10:00:00Z'); // 11:00 in Lagos, well inside the window
  const at = (min) => new Date(T0.getTime() + min * 60_000);
  const attempts = async () => (await admin.query('select status, attempts, next_attempt_at from messages where id=$1', [s3.rows[0].id])).rows[0];
  fakeTransport.fail = Object.assign(new Error('connection timed out'), { responseCode: 421 });
  await sendTick({ now: T0 });
  let row = await attempts();
  assert.equal(row.status, 'queued'); assert.equal(row.attempts, 1); assert.ok(row.next_attempt_at > T0);
  await sendTick({ now: at(1) });
  assert.equal((await attempts()).attempts, 1, 'not retried before its time');
  await sendTick({ now: at(15) });
  assert.equal((await attempts()).attempts, 2);
  await sendTick({ now: at(60) });
  row = await attempts();
  assert.equal(row.status, 'failed'); assert.equal(row.attempts, 3);
  fakeTransport.fail = null;

  // too many bounces pause the domain before it hurts the sender's reputation
  await quiet();
  const key2 = await newWs('Pause Client');
  const p = await addDomain(key2, 'pause-mail.example');
  await verify(key2, p); await setWarm(p.id);
  await seed(key2, p, [...Array.from({ length: 48 }, () => ({ status: 'sent' })), { status: 'bounced' }, { status: 'bounced' }, { status: 'queued' }]);
  sent = [];
  await sendTick({ now: WED_1630 });
  assert.equal(sent.length, 0);
  const st = (await call('/v1/send/stats', { key: key2 })).json.domains[0];
  assert.equal(st.status, 'paused'); assert.match(st.pausedReason, /bounce rate/);
  assert.equal((await call(`/v1/sending-domains/${p.id}/resume`, { key: key2, method: 'POST' })).json.resumed, true);

  // a single spam complaint pauses immediately
  await quiet();
  const key3 = await newWs('Complaint Client');
  const c = await addDomain(key3, 'complain-mail.example');
  await verify(key3, c); await setWarm(c.id);
  await seed(key3, c, [{ status: 'sent' }, { status: 'complained' }, { status: 'queued' }]);
  await sendTick({ now: WED_1630 });
  assert.match((await call('/v1/send/stats', { key: key3 })).json.domains[0].pausedReason, /complaint/);
});

const reply = ({ from = 'person@seed.example', to, subject = 'Re: hi', body, inReplyTo, extra = '', id = crypto.randomUUID() }) =>
  `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${id}@mail.seed.example>\r\n${inReplyTo ? `In-Reply-To: <${inReplyTo}>\r\nReferences: <${inReplyTo}>\r\n` : ''}${extra}Content-Type: text/plain\r\n\r\n${body}\r\n`;

test('replies: matched, sorted, and the right opt-outs applied; bounces, complaints, duplicates', async () => {
  const key = await newWs('Inbox Client');
  const d = await addDomain(key, 'inbox-mail.example');
  await verify(key, d);
  const s = await seed(key, d, Array.from({ length: 7 }, (_, i) => ({ status: 'sent', email: `r${i}@seed.example` })));
  const inbound = (raw) => call('/v1/inbound/raw', { key, method: 'POST', raw });
  const to = 'hello@inbox-mail.example';

  const a = await inbound(reply({ from: 'r0@seed.example', to, body: 'Yes, interested. Please send pricing.', inReplyTo: s.rows[0].messageId }));
  assert.equal(a.json.category, 'interested'); assert.equal(a.json.by, 'rule'); assert.equal(a.json.matched, true);

  const dup = await inbound(reply({ from: 'r0@seed.example', to, body: 'Yes, interested.', inReplyTo: s.rows[0].messageId, id: 'same-id' }));
  const dup2 = await inbound(reply({ from: 'r0@seed.example', to, body: 'Yes, interested.', inReplyTo: s.rows[0].messageId, id: 'same-id' }));
  assert.equal(dup2.json.duplicate, true);

  // matched by sender address when the mail app dropped the thread headers
  const b = await inbound(reply({ from: 'r1@seed.example', to, body: 'Not now, maybe next quarter.' }));
  assert.equal(b.json.category, 'not_now'); assert.equal(b.json.matched, true);

  const ooo = await inbound(reply({ from: 'r2@seed.example', to, body: 'I am away.', extra: 'Auto-Submitted: auto-replied\r\n', inReplyTo: s.rows[2].messageId }));
  assert.equal(ooo.json.category, 'auto_reply');

  // "no thanks": this client stops; other clients are not affected
  const no = await inbound(reply({ from: 'r3@seed.example', to, body: 'No thanks, not interested.', inReplyTo: s.rows[3].messageId }));
  assert.equal(no.json.category, 'not_interested');
  assert.equal((await admin.query("select count(*)::int n from do_not_contact where workspace_id=$1 and value='r3@seed.example'", [s.ws])).rows[0].n, 1);
  assert.equal((await admin.query("select count(*)::int n from do_not_contact where workspace_id is null and value='r3@seed.example'")).rows[0].n, 0);
  assert.equal((await admin.query('select status from leads where id=$1', [s.rows[3].leadId])).rows[0].status, 'suppressed');

  // "stop emailing me": everywhere
  const stop = await inbound(reply({ from: 'r4@seed.example', to, body: 'Please stop emailing me and remove me.', inReplyTo: s.rows[4].messageId }));
  assert.equal(stop.json.category, 'unsubscribe');
  assert.equal((await admin.query("select count(*)::int n from do_not_contact where workspace_id is null and value='r4@seed.example'")).rows[0].n, 1);

  // delivery failure notice
  const dsn = `From: MAILER-DAEMON@mx.seed.example\r\nTo: ${to}\r\nSubject: Undelivered Mail Returned to Sender\r\nMessage-ID: <dsn-${crypto.randomUUID()}@mx.seed.example>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/report; report-type=delivery-status; boundary="b1"\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\nDelivery failed.\r\n--b1\r\nContent-Type: message/delivery-status\r\n\r\nFinal-Recipient: rfc822; r5@seed.example\r\nAction: failed\r\nStatus: 5.1.1\r\n\r\n--b1\r\nContent-Type: message/rfc822\r\n\r\nMessage-ID: <${s.rows[5].messageId}>\r\nSubject: hi\r\n\r\n--b1--\r\n`;
  const bounce = await inbound(dsn);
  assert.equal(bounce.json.category, 'bounce'); assert.equal(bounce.json.matched, true);
  assert.equal((await admin.query('select status from messages where id=$1', [s.rows[5].id])).rows[0].status, 'bounced');
  assert.equal((await admin.query("select count(*)::int n from do_not_contact where workspace_id is null and value='r5@seed.example' and reason='hard bounce'")).rows[0].n, 1);

  // spam complaint report
  const arf = `From: complaints@isp.example\r\nTo: ${to}\r\nSubject: Complaint\r\nMessage-ID: <arf-${crypto.randomUUID()}@isp.example>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/report; report-type=feedback-report; boundary="b2"\r\n\r\n--b2\r\nContent-Type: text/plain\r\n\r\nSpam report.\r\n--b2\r\nContent-Type: message/feedback-report\r\n\r\nFeedback-Type: abuse\r\n\r\n--b2\r\nContent-Type: message/rfc822\r\n\r\nMessage-ID: <${s.rows[6].messageId}>\r\n\r\n--b2--\r\n`;
  const cmp = await inbound(arf);
  assert.equal(cmp.json.category, 'complaint');
  assert.equal((await admin.query('select status from messages where id=$1', [s.rows[6].id])).rows[0].status, 'complained');
  assert.equal((await admin.query("select count(*)::int n from do_not_contact where workspace_id is null and value='r6@seed.example'")).rows[0].n, 1);

  // an unclear reply goes to the model; with the free mock model it stays "other"
  const odd = await inbound(reply({ from: 'stranger@seed.example', to, body: 'Hmm, ok then.' }));
  assert.equal(odd.json.category, 'other'); assert.equal(odd.json.matched, false);
  const original = providers.mock;
  providers.mock = async () => ({ text: '{"category":"interested","confidence":0.8}', inputTokens: 10, outputTokens: 5 });
  try {
    const m = await inbound(reply({ from: 'stranger2@seed.example', to, body: 'Hmm, ok then, go on.' }));
    assert.equal(m.json.category, 'interested'); assert.equal(m.json.by, 'model');
  } finally { providers.mock = original; }

  // the client's inbox, and a correction that sticks
  const list = (await call('/v1/replies', { key })).json.replies;
  assert.ok(list.length >= 9);
  const interested = (await call('/v1/replies?category=interested', { key })).json.replies;
  assert.ok(interested.every((r) => r.category === 'interested'));
  const fix = await call(`/v1/replies/${list.find((r) => r.category === 'other').id}`, { key, method: 'PATCH', body: { category: 'not_now' } });
  assert.equal(fix.json.updated, true);
  assert.ok((await call('/v1/replies', { key })).json.replies.some((r) => r.category_by === 'client'));

  // nobody else can read or post into this inbox
  const other = await newWs('Nosy');
  assert.equal((await call('/v1/replies', { key: other })).json.replies.length, 0);
  assert.equal((await call('/v1/messages', { key: other })).json.messages.length, 0);
  assert.equal((await call('/v1/sending-domains', { key: other })).json.domains.length, 0);
  assert.equal((await call(`/v1/sending-domains/${d.id}/verify`, { key: other, method: 'POST' })).status, 404);
  assert.equal((await call('/v1/inbound/raw', { method: 'POST', raw: 'x' })).status, 401);
});

test('mailbox polling hands each fetched email to the right client', async () => {
  const key = await newWs('Poll Client');
  const d = await addDomain(key, 'poll-mail.example', { imap: { host: 'imap.poll-mail.example', user: 'hello', pass: 'pw' } });
  assert.equal(d.hasMailbox, true);
  assert.ok(!JSON.stringify(d).includes('imap.poll'), 'mailbox settings are never returned');
  await verify(key, d);
  const s = await seed(key, d, [{ status: 'sent', email: 'poll1@seed.example' }]);
  let asked;
  const stats = await pollMailboxes(async (cfg) => { asked = cfg; return [reply({ from: 'poll1@seed.example', to: 'hello@poll-mail.example', body: 'Interested, call me.', inReplyTo: s.rows[0].messageId })]; });
  assert.equal(asked.host, 'imap.poll-mail.example'); assert.equal(asked.pass, 'pw');
  assert.ok(stats.messages >= 1);
  assert.equal((await call('/v1/replies', { key })).json.replies[0].category, 'interested');
  assert.equal((await pollMailboxes(async () => { throw new Error('mailbox down'); })).errors >= 1, true);
});
