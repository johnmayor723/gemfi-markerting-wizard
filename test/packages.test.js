import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

process.env.ADMIN_KEY = 'test-admin-key';
process.env.QUEUE_NAME = 'test-' + process.pid;
const { migrate } = await import('../src/migrate.js');
const { createApp } = await import('../src/app.js');
const { pool } = await import('../src/db.js');
const { queue, connection } = await import('../src/queue.js');
const { createClient, AgentApiError } = await import('../packages/client/index.js');

let server, base;
before(async () => { await migrate(); server = createApp().listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.close(); await queue.close(); await connection.quit(); await pool.end(); });

test('client package: calls the API with the key and raises readable errors', async () => {
  const ws = await (await fetch(`${base}/v1/workspaces`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': 'test-admin-key' }, body: JSON.stringify({ name: 'Package Client' }) })).json();
  const agent = createClient({ apiKey: ws.apiKey, baseUrl: base + '/' });
  assert.equal((await agent.workspace()).name, 'Package Client');
  assert.deepEqual((await agent.chat.sites()).sites, []);
  assert.deepEqual((await agent.social.accounts()).accounts, []);
  assert.equal((await agent.dnc.add({ kind: 'email', value: 'no@pkg.example' })).value ?? 'no@pkg.example', 'no@pkg.example');
  await assert.rejects(() => agent.chat.createSite({ name: 'x' }), (e) => e instanceof AgentApiError && e.status === 400 && e.body.error === 'invalid_request');
  await assert.rejects(() => createClient({ apiKey: 'ma_wrong', baseUrl: base }).workspace(), (e) => e.status === 401);
  assert.throws(() => createClient({}), /needs apiKey/);
});

test('widget package: loads the script once, does nothing on a server, and works from React', async () => {
  // on a server there is no window: nothing happens and nothing throws
  const { loadChatWidget, openChat } = await import('../packages/chat-widget/index.js');
  assert.equal(await loadChatWidget({ siteKey: 'pk_x', apiBase: 'http://x.test' }), false);
  openChat();

  const dom = new JSDOM('<!doctype html><body><div id="app"></div></body>', { url: 'http://acme.example/', pretendToBeVisual: true });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  try {
    const loaded = loadChatWidget({ siteKey: 'pk_abc', apiBase: 'https://agent.example.com/', open: true });
    const again = loadChatWidget({ siteKey: 'pk_abc', apiBase: 'https://agent.example.com' });
    assert.strictEqual(loaded, again, 'a second call reuses the first');
    const tags = dom.window.document.querySelectorAll('script[data-site-key]');
    assert.equal(tags.length, 1);
    assert.equal(tags[0].src, 'https://agent.example.com/chat/widget.js');
    assert.equal(tags[0].getAttribute('data-site-key'), 'pk_abc'); assert.equal(tags[0].getAttribute('data-open'), 'true');
    tags[0].dispatchEvent(new dom.window.Event('load'));
    assert.equal(await loaded, true);
    await assert.rejects(() => loadChatWidget({ siteKey: '', apiBase: 'x' }), /needs siteKey/);
    let called = 0; dom.window.AgentChat = { open: () => called++, close: () => called += 10 };
    openChat(); (await import('../packages/chat-widget/index.js')).closeChat();
    assert.equal(called, 11);

    // React
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const React = (await import('react')).default ?? (await import('react'));
    const { createRoot } = await import('react-dom/client');
    const { ChatWidget } = await import('../packages/chat-widget/react.js');
    const root = createRoot(dom.window.document.getElementById('app'));
    await React.act(async () => { root.render(React.createElement(ChatWidget, { siteKey: 'pk_react', apiBase: 'https://agent.example.com' })); });
    assert.equal(dom.window.document.querySelectorAll('script[data-site-key="pk_react"]').length, 1);
    await React.act(async () => { root.render(React.createElement(ChatWidget, { siteKey: 'pk_react', apiBase: 'https://agent.example.com' })); });
    assert.equal(dom.window.document.querySelectorAll('script[data-site-key="pk_react"]').length, 1, 're-rendering does not add it twice');
    await React.act(async () => root.unmount());
  } finally { delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT; dom.window.close(); }
});
