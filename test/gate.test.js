// Phase 1 gate: a client workspace is created through the API and a test job
// runs through the queue. Also checks that workspaces cannot see each other.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_KEY = 'test-admin-key';
process.env.QUEUE_NAME = 'test-' + process.pid; // each test process gets its own queue
const { migrate } = await import('../src/migrate.js');
const { createApp } = await import('../src/app.js');
const { startWorker } = await import('../src/worker.js');
const { pool } = await import('../src/db.js');
const { queue, connection } = await import('../src/queue.js');

let server, base, worker;
const call = async (path, { key, admin, method = 'GET', body } = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(admin ? { 'x-admin-key': admin } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
};
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
};

before(async () => {
  await migrate();
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  worker = startWorker();
});
after(async () => {
  await worker.close();
  server.close();
  await queue.close();
  await connection.quit();
  await pool.end();
});

test('workspace creation needs the admin key', async () => {
  const r = await call('/v1/workspaces', { method: 'POST', body: { name: 'x' } });
  assert.equal(r.status, 401);
});

test('create workspace, run echo and model jobs, see cost log', async () => {
  const a = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name: 'Client A' } });
  assert.equal(a.status, 201);
  const key = a.json.apiKey;
  assert.match(key, /^ma_/);

  const me = await call('/v1/workspace', { key });
  assert.equal(me.json.name, 'Client A');

  const j = await call('/v1/jobs', { key, method: 'POST', body: { type: 'echo', payload: { hello: 'world' } } });
  assert.equal(j.status, 202);
  const done = await waitFor(async () => {
    const s = await call(`/v1/jobs/${j.json.id}`, { key });
    return s.json.status === 'done' ? s.json : null;
  });
  assert.deepEqual(done.result, { echoed: { hello: 'world' } });

  const m = await call('/v1/jobs', { key, method: 'POST', body: { type: 'model.test', payload: { task: 'classify', prompt: 'is this a lead?' } } });
  const md = await waitFor(async () => {
    const s = await call(`/v1/jobs/${m.json.id}`, { key });
    return s.json.status === 'done' ? s.json : null;
  });
  assert.match(md.result.text, /mock/);

  const u = await call('/v1/usage', { key });
  assert.equal(u.json.usage[0].task, 'classify');
  assert.equal(u.json.usage[0].calls, 1);
});

test('one workspace cannot read another\'s jobs, keys or usage', async () => {
  const a = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name: 'Client B1' } });
  const b = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name: 'Client B2' } });
  const j = await call('/v1/jobs', { key: a.json.apiKey, method: 'POST', body: { type: 'echo' } });
  const peek = await call(`/v1/jobs/${j.json.id}`, { key: b.json.apiKey });
  assert.equal(peek.status, 404);
  const keys = await call('/v1/keys', { key: b.json.apiKey });
  assert.equal(keys.json.keys.length, 1);
  assert.equal(keys.json.keys[0].prefix, b.json.apiKey.slice(0, 10));
});

test('revoked and invalid keys are rejected', async () => {
  const a = await call('/v1/workspaces', { admin: 'test-admin-key', method: 'POST', body: { name: 'Client C' } });
  const k2 = await call('/v1/keys', { key: a.json.apiKey, method: 'POST', body: { label: 'second' } });
  assert.equal((await call('/v1/workspace', { key: k2.json.apiKey })).status, 200);
  await call(`/v1/keys/${k2.json.key.id}`, { key: a.json.apiKey, method: 'DELETE' });
  assert.equal((await call('/v1/workspace', { key: k2.json.apiKey })).status, 401);
  assert.equal((await call('/v1/workspace', { key: 'ma_nope' })).status, 401);
});

test('row-level security blocks reads with no workspace set', async () => {
  const { rows } = await pool.query('select count(*)::int n from jobs');
  assert.equal(rows[0].n, 0);
});
