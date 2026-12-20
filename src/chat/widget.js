/* Chat widget. Paste: <script src=".../chat/widget.js" data-site-key="pk_..." async></script>
   Everything is drawn inside a shadow root so the page's styles cannot break it, and all text is
   inserted with textContent so nothing a visitor or the assistant writes can run as code. */
(function () {
  'use strict';
  if (window.AgentChat && window.AgentChat.started) return;
  var script = document.currentScript || document.querySelector('script[data-site-key]');

  function start(opts) {
    var key = opts.siteKey, api = String(opts.apiBase || '').replace(/\/$/, '');
    if (!key || !api || document.getElementById('agentchat-host-' + key)) return;
    var mem = {};
    var store = {
      get: function (k) { try { return window.localStorage.getItem(k); } catch (e) { return mem[k] || null; } },
      set: function (k, v) { try { window.localStorage.setItem(k, v); } catch (e) { mem[k] = v; } },
      del: function (k) { try { window.localStorage.removeItem(k); } catch (e) { delete mem[k]; } }
    };
    var vk = 'agentchat:' + key + ':v', ck = 'agentchat:' + key + ':c';
    var visitor = store.get(vk);
    if (!visitor) {
      var a = new Uint8Array(16); (window.crypto || {}).getRandomValues ? window.crypto.getRandomValues(a) : a.forEach(function (_, i) { a[i] = Math.floor(Math.random() * 256); });
      visitor = Array.prototype.map.call(a, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
      store.set(vk, visitor);
    }
    var conversation = store.get(ck) || null;

    function post(path, body) {
      return fetch(api + '/chat/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, json: j }; }); });
    }

    fetch(api + '/chat/config?key=' + encodeURIComponent(key)).then(function (r) { return r.ok ? r.json() : null; }).then(function (cfg) {
      if (cfg) build(cfg);
    }).catch(function () { /* the page works fine without the chat */ });

    function el(tag, attrs, text) {
      var e = document.createElement(tag);
      if (attrs) for (var k in attrs) e.setAttribute(k, attrs[k]);
      if (text != null) e.textContent = text;
      return e;
    }

    function build(cfg) {
      var color = /^#[0-9a-fA-F]{6}$/.test(cfg.color) ? cfg.color : '#1f6feb';
      var host = el('div', { id: 'agentchat-host-' + key });
      var root = host.attachShadow({ mode: 'open' });
      var style = el('style');
      style.textContent =
        ':host{all:initial}*{box-sizing:border-box;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}' +
        '.btn{position:fixed;right:20px;bottom:20px;width:56px;height:56px;border-radius:50%;border:0;background:' + color + ';color:#fff;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25);font-size:24px;z-index:2147483000}' +
        '.panel{position:fixed;right:20px;bottom:88px;width:340px;max-width:calc(100vw - 24px);height:480px;max-height:calc(100vh - 110px);background:#fff;color:#1b1f24;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.28);display:none;flex-direction:column;overflow:hidden;z-index:2147483000}' +
        '.panel.open{display:flex}.head{background:' + color + ';color:#fff;padding:12px 14px;display:flex;justify-content:space-between;align-items:center;font-weight:600}' +
        '.x{background:none;border:0;color:#fff;font-size:20px;cursor:pointer}.notice{font-size:11px;color:#57606a;padding:6px 12px;background:#f6f8fa;border-bottom:1px solid #e5e8eb}' +
        '.msgs{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px}' +
        '.m{max-width:85%;padding:8px 11px;border-radius:12px;font-size:14px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word}' +
        '.v{align-self:flex-end;background:' + color + ';color:#fff}.a{align-self:flex-start;background:#eef1f4}.src{font-size:11px;margin-top:4px}.src a{color:#57606a}' +
        'form{display:flex;gap:6px;padding:10px;border-top:1px solid #e5e8eb}input,textarea{flex:1;border:1px solid #c9d1d9;border-radius:8px;padding:8px;font-size:14px;min-width:0}' +
        'button.send,button.go{border:0;border-radius:8px;background:' + color + ';color:#fff;padding:0 14px;font-size:14px;cursor:pointer}button:disabled{opacity:.5}' +
        '.lead{padding:10px;border-top:1px solid #e5e8eb;display:none;flex-direction:column;gap:6px}.lead.show{display:flex}.lead .h{display:none}' +
        '.lead button{height:36px}.ok{font-size:13px;color:#1a7f37;padding:4px 0}';
      root.appendChild(style);

      var btn = el('button', { class: 'btn', type: 'button', 'aria-label': 'Open chat' }, '\u{1F4AC}');
      var panel = el('div', { class: 'panel', role: 'dialog', 'aria-label': cfg.name + ' chat' });
      var head = el('div', { class: 'head' }); head.appendChild(el('span', null, cfg.name));
      var close = el('button', { class: 'x', type: 'button', 'aria-label': 'Close chat' }, '\u00d7'); head.appendChild(close);
      var msgs = el('div', { class: 'msgs', 'aria-live': 'polite' });
      var lead = el('form', { class: 'lead' });
      var form = el('form', null);
      var input = el('input', { type: 'text', maxlength: '500', placeholder: 'Type your question', 'aria-label': 'Your message', autocomplete: 'off' });
      var send = el('button', { class: 'send', type: 'submit' }, 'Send');
      form.appendChild(input); form.appendChild(send);
      panel.appendChild(head); panel.appendChild(el('div', { class: 'notice' }, cfg.notice)); panel.appendChild(msgs); panel.appendChild(lead); panel.appendChild(form);
      root.appendChild(btn); root.appendChild(panel);

      function add(who, text, sources) {
        var m = el('div', { class: 'm ' + (who === 'v' ? 'v' : 'a') }, text);
        if (sources && sources.length) {
          var s = el('div', { class: 'src' }, 'Source: ');
          sources.forEach(function (u, i) {
            if (!/^https?:\/\//i.test(u)) return;
            var a = el('a', { href: u, target: '_blank', rel: 'noopener noreferrer' }, 'page ' + (i + 1)); s.appendChild(a); s.appendChild(document.createTextNode(' '));
          });
          m.appendChild(s);
        }
        msgs.appendChild(m); msgs.scrollTop = msgs.scrollHeight; return m;
      }
      add('a', cfg.greeting);

      function showLead() {
        if (lead.classList.contains('show') || lead.getAttribute('data-done')) return;
        lead.textContent = '';
        var name = el('input', { type: 'text', maxlength: '120', placeholder: 'Your name', 'aria-label': 'Your name' });
        var email = el('input', { type: 'email', maxlength: '200', placeholder: 'Email', 'aria-label': 'Email' });
        var phone = el('input', { type: 'tel', maxlength: '25', placeholder: 'or phone', 'aria-label': 'Phone' });
        var note = el('textarea', { maxlength: '1000', rows: '2', placeholder: 'Anything we should know?', 'aria-label': 'Message' });
        var trap = el('input', { class: 'h', type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off', 'aria-hidden': 'true' });
        var go = el('button', { class: 'go', type: 'submit' }, 'Send my details');
        var msg = el('div', { class: 'ok' });
        [name, email, phone, note, trap, go, msg].forEach(function (x) { lead.appendChild(x); });
        lead.classList.add('show');
        lead.onsubmit = function (e) {
          e.preventDefault();
          if (!email.value && !phone.value) { msg.style.color = '#cf222e'; msg.textContent = 'Please add an email or phone number.'; return; }
          go.disabled = true;
          post('lead', { key: key, visitorId: visitor, conversationId: conversation, name: name.value, email: email.value || undefined, phone: phone.value || undefined, message: note.value || undefined, website: trap.value || undefined })
            .then(function (r) {
              if (r.ok) { lead.textContent = ''; lead.setAttribute('data-done', '1'); lead.appendChild(el('div', { class: 'ok' }, 'Thank you. The team will get back to you.')); }
              else { go.disabled = false; msg.style.color = '#cf222e'; msg.textContent = r.json && r.json.detail ? 'Please add ' + r.json.detail + '.' : 'Could not send. Please check your details.'; }
            }).catch(function () { go.disabled = false; msg.style.color = '#cf222e'; msg.textContent = 'Could not send. Please try again.'; });
        };
      }

      form.onsubmit = function (e) {
        e.preventDefault();
        var text = input.value.trim(); if (!text) return;
        input.value = ''; add('v', text); send.disabled = true;
        var wait = add('a', '\u2026');
        post('message', { key: key, visitorId: visitor, conversationId: conversation || undefined, text: text, pageUrl: location.origin + location.pathname })
          .then(function (r) {
            send.disabled = false;
            if (r.json && r.json.conversationId) { conversation = r.json.conversationId; store.set(ck, conversation); }
            wait.textContent = (r.json && r.json.reply) || 'Sorry, something went wrong. Please try again.';
            if (r.ok && r.json.sources && r.json.sources.length && !r.json.handoff) {
              var s = el('div', { class: 'src' }, 'Source: ');
              r.json.sources.forEach(function (u, i) { if (/^https?:\/\//i.test(u)) { s.appendChild(el('a', { href: u, target: '_blank', rel: 'noopener noreferrer' }, 'page ' + (i + 1))); s.appendChild(document.createTextNode(' ')); } });
              wait.appendChild(s);
            }
            if (r.ok && r.json.handoff && conversation) showLead();
            msgs.scrollTop = msgs.scrollHeight;
          }).catch(function () { send.disabled = false; wait.textContent = 'Sorry, something went wrong. Please try again.'; });
      };

      function open() { panel.classList.add('open'); btn.setAttribute('aria-label', 'Close chat'); input.focus(); }
      function shut() { panel.classList.remove('open'); btn.setAttribute('aria-label', 'Open chat'); btn.focus(); }
      btn.onclick = function () { panel.classList.contains('open') ? shut() : open(); };
      close.onclick = shut;
      panel.addEventListener('keydown', function (e) { if (e.key === 'Escape') shut(); });
      document.body.appendChild(host);
      window.AgentChat.open = open; window.AgentChat.close = shut;
      if (opts.open) open();
    }
  }

  window.AgentChat = { started: true, init: start };
  if (script && script.getAttribute('data-site-key') && script.src) {
    start({ siteKey: script.getAttribute('data-site-key'), apiBase: new URL(script.src).origin, open: script.getAttribute('data-open') === 'true' });
  }
})();
