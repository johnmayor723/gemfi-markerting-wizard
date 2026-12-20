import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { pool, withWorkspace } from '../db.js';
import { config } from '../config.js';
import { answerVisitor, REPLIES } from '../chat/answer.js';
import { allow, originAllowed } from '../chat/limits.js';
import { track } from '../docs/track.js';

const UUID = /^[0-9a-f-]{36}$/;
const id = z.string().regex(UUID);
const newKey = () => 'pk_' + crypto.randomBytes(18).toString('base64url');
const snippet = (key) => `<script src="${config.mail.publicUrl}/chat/widget.js" data-site-key="${key}" async></script>`;
const domainList = z.array(z.string().min(3).max(200).regex(/^[a-z0-9.-]+\.[a-z]{2,}$|^localhost$/i)).max(20);
const out = (s) => ({ ...s, snippet: snippet(s.site_key) });

// ---------- dashboard routes (API key) ----------
export function chatAdminRoutes(v1) {
  v1.post('/chat/sites', async (req, res, next) => {
    try {
      const b = z.object({
        name: z.string().min(1).max(120), profileId: id, allowedDomains: domainList.min(1),
        assistantName: z.string().min(1).max(40).optional(), greeting: z.string().min(1).max(300).optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), notice: z.string().min(1).max(300).optional(),
        allowNoOrigin: z.boolean().optional(), dailyMessageCap: z.number().int().min(1).max(100000).optional(), retentionDays: z.number().int().min(1).max(730).optional(),
      }).parse(req.body);
      const row = await withWorkspace(req.workspaceId, async (c) => {
        const p = (await c.query("select id from business_profiles where id=$1 and status='ready'", [b.profileId])).rows[0];
        if (!p) return null;
        return (await c.query(
          `insert into chat_sites(workspace_id,profile_id,name,site_key,allowed_domains,assistant_name,greeting,color,notice,allow_no_origin,daily_message_cap,retention_days)
           values ($1,$2,$3,$4,$5,coalesce($6,'Assistant'),coalesce($7,'Hi! Ask me anything about our business.'),coalesce($8,'#1f6feb'),
             coalesce($9,'You are chatting with an AI assistant. Chats are saved so the team can follow up.'),coalesce($10,false),coalesce($11,500),coalesce($12,90)) returning *`,
          [req.workspaceId, b.profileId, b.name, newKey(), b.allowedDomains.map((d) => d.toLowerCase()), b.assistantName, b.greeting, b.color, b.notice, b.allowNoOrigin, b.dailyMessageCap, b.retentionDays])).rows[0];
      });
      if (!row) return res.status(404).json({ error: 'profile_not_ready' });
      res.status(201).json(out(row));
    } catch (e) { next(e); }
  });

  v1.get('/chat/sites', async (req, res, next) => {
    try { res.json({ sites: (await withWorkspace(req.workspaceId, async (c) => (await c.query('select * from chat_sites order by created_at')).rows)).map(out) }); } catch (e) { next(e); }
  });

  v1.patch('/chat/sites/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const b = z.object({
        name: z.string().min(1).max(120).optional(), allowedDomains: domainList.min(1).optional(), status: z.enum(['active', 'paused']).optional(),
        assistantName: z.string().min(1).max(40).optional(), greeting: z.string().min(1).max(300).optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        notice: z.string().min(1).max(300).optional(), allowNoOrigin: z.boolean().optional(), dailyMessageCap: z.number().int().min(1).max(100000).optional(), retentionDays: z.number().int().min(1).max(730).optional(),
      }).parse(req.body);
      const row = await withWorkspace(req.workspaceId, async (c) => (await c.query(
        `update chat_sites set name=coalesce($2,name), allowed_domains=coalesce($3,allowed_domains), status=coalesce($4,status), assistant_name=coalesce($5,assistant_name),
           greeting=coalesce($6,greeting), color=coalesce($7,color), notice=coalesce($8,notice), allow_no_origin=coalesce($9,allow_no_origin),
           daily_message_cap=coalesce($10,daily_message_cap), retention_days=coalesce($11,retention_days) where id=$1 returning *`,
        [req.params.id, b.name, b.allowedDomains?.map((d) => d.toLowerCase()), b.status, b.assistantName, b.greeting, b.color, b.notice, b.allowNoOrigin, b.dailyMessageCap, b.retentionDays])).rows[0]);
      row ? res.json(out(row)) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  // A new key stops the old one working at once. The snippet has to be pasted again.
  v1.post('/chat/sites/:id/rotate-key', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const row = await withWorkspace(req.workspaceId, async (c) => (await c.query('update chat_sites set site_key=$2 where id=$1 returning *', [req.params.id, newKey()])).rows[0]);
      row ? res.json(out(row)) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  v1.delete('/chat/sites/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const n = await withWorkspace(req.workspaceId, async (c) => (await c.query('delete from chat_sites where id=$1', [req.params.id])).rowCount);
      res.status(n ? 200 : 404).json({ deleted: n === 1 });
    } catch (e) { next(e); }
  });

  v1.get('/chat/conversations', async (req, res, next) => {
    try {
      const q = z.object({ siteId: id.optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
      const rows = await withWorkspace(req.workspaceId, async (c) => (await c.query(
        `select c.id, c.site_id, c.page_url, c.started_at, c.last_at, c.messages, (l.id is not null) as left_details,
           (select count(*)::int from chat_messages m where m.conversation_id=c.id and m.answered=false) as unanswered
         from chat_conversations c left join chat_leads l on l.conversation_id=c.id where ($1::uuid is null or c.site_id=$1) order by c.last_at desc limit $2`, [q.siteId || null, q.limit])).rows);
      res.json({ conversations: rows });
    } catch (e) { next(e); }
  });

  v1.get('/chat/conversations/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const r = await withWorkspace(req.workspaceId, async (c) => {
        const conv = (await c.query('select id, site_id, page_url, started_at, last_at from chat_conversations where id=$1', [req.params.id])).rows[0];
        if (!conv) return null;
        return { ...conv, messages: (await c.query('select role, text, answered, meta, created_at from chat_messages where conversation_id=$1 order by created_at', [conv.id])).rows };
      });
      r ? res.json(r) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  // A visitor asks for their chat to be deleted: this removes it and any details they left.
  v1.delete('/chat/conversations/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const n = await withWorkspace(req.workspaceId, async (c) => (await c.query('delete from chat_conversations where id=$1', [req.params.id])).rowCount);
      res.status(n ? 200 : 404).json({ deleted: n === 1 });
    } catch (e) { next(e); }
  });

  v1.get('/chat/leads', async (req, res, next) => {
    try {
      const q = z.object({ siteId: id.optional(), status: z.enum(['new', 'contacted', 'closed']).optional() }).parse(req.query);
      const rows = await withWorkspace(req.workspaceId, async (c) => (await c.query(
        'select * from chat_leads where ($1::uuid is null or site_id=$1) and ($2::text is null or status=$2) order by created_at desc limit 200', [q.siteId || null, q.status || null])).rows);
      res.json({ leads: rows });
    } catch (e) { next(e); }
  });

  v1.patch('/chat/leads/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const { status } = z.object({ status: z.enum(['new', 'contacted', 'closed']) }).parse(req.body);
      const row = await withWorkspace(req.workspaceId, async (c) => (await c.query('update chat_leads set status=$2 where id=$1 returning *', [req.params.id, status])).rows[0]);
      row ? res.json(row) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  // What visitors asked that the site could not answer: the list of pages or facts to add.
  v1.get('/chat/stats', async (req, res, next) => {
    try {
      const { siteId } = z.object({ siteId: id.optional() }).parse(req.query);
      const r = await withWorkspace(req.workspaceId, async (c) => {
        const p = [siteId || null];
        const s = (await c.query(`select count(distinct c.id)::int conversations,
            count(*) filter (where m.role='visitor')::int visitor_messages, count(*) filter (where m.answered is true)::int answered, count(*) filter (where m.answered is false)::int unanswered
          from chat_conversations c left join chat_messages m on m.conversation_id=c.id where ($1::uuid is null or c.site_id=$1)`, p)).rows[0];
        const leads = (await c.query('select count(*)::int n from chat_leads where ($1::uuid is null or site_id=$1)', p)).rows[0].n;
        const gaps = (await c.query(`select prev.text as question, m.created_at from chat_messages m
            join lateral (select text from chat_messages v where v.conversation_id=m.conversation_id and v.role='visitor' and v.created_at <= m.created_at order by v.created_at desc limit 1) prev on true
            join chat_conversations c on c.id=m.conversation_id
            where m.answered=false and ($1::uuid is null or c.site_id=$1) order by m.created_at desc limit 20`, p)).rows;
        return { ...s, leads, unansweredQuestions: gaps };
      });
      res.json(r);
    } catch (e) { next(e); }
  });
}

// ---------- public routes (site key + allowed domain; no API key) ----------
const siteByKey = async (key) => (await pool.query('select * from chat_site_by_key($1)', [String(key || '').slice(0, 80)])).rows[0];
const cors = (req, res, site) => {
  const o = req.headers.origin;
  if (o && site && originAllowed(site, o)) { res.setHeader('access-control-allow-origin', o); res.setHeader('vary', 'Origin'); }
};
const ip = (req) => req.ip || req.socket.remoteAddress || 'x';

export function chatPublicRoutes(app) {
  const r = track(express.Router(), '/chat');
  r.use(express.json({ limit: '8kb' }));

  // Preflight carries no key, so it only says what is allowed; the real request is checked in full.
  r.use((req, res, next) => {
    if (req.method !== 'OPTIONS') return next();
    if (req.headers.origin) res.setHeader('access-control-allow-origin', req.headers.origin);
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-max-age', '600');
    res.status(204).end();
  });

  const gate = async (req, res, key) => {
    const site = await siteByKey(key);
    cors(req, res, site);
    if (!site || site.status !== 'active') { res.status(403).json({ error: 'unavailable' }); return null; }
    if (!originAllowed(site, req.headers.origin)) { res.status(403).json({ error: 'domain_not_allowed' }); return null; }
    return site;
  };

  r.get('/config', async (req, res, next) => {
    try {
      if (!allow(`cfg:${ip(req)}`, 120, 60_000)) return res.status(429).json({ error: 'slow_down' });
      const site = await gate(req, res, req.query.key);
      if (!site) return;
      res.json({ name: site.assistant_name, greeting: site.greeting, color: site.color, notice: site.notice, business: site.name });
    } catch (e) { next(e); }
  });

  r.post('/message', async (req, res, next) => {
    try {
      const b = z.object({ key: z.string().max(80), visitorId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), conversationId: id.optional(),
        text: z.string().trim().min(1).max(500), pageUrl: z.string().max(300).optional() }).safeParse(req.body);
      if (!b.success) { cors(req, res, await siteByKey(req.body?.key)); return res.status(400).json({ error: 'invalid_request' }); }
      const site = await gate(req, res, b.data.key);
      if (!site) return;
      if (!allow(`msg:${site.id}:${ip(req)}`, 15, 60_000) || !allow(`vis:${b.data.visitorId}`, 10, 60_000)) return res.status(429).json({ error: 'slow_down' });
      const { text, visitorId } = b.data;

      const ctx = await withWorkspace(site.workspace_id, async (c) => {
        const today = (await c.query(`select count(*)::int n from chat_messages m join chat_conversations v on v.id=m.conversation_id
          where v.site_id=$1 and m.role='visitor' and m.created_at > now() - interval '24 hours'`, [site.id])).rows[0].n;
        if (today >= site.daily_message_cap) return { capped: true };
        let conv = b.data.conversationId && (await c.query('select * from chat_conversations where id=$1 and site_id=$2 and visitor_id=$3', [b.data.conversationId, site.id, visitorId])).rows[0];
        if (!conv) conv = (await c.query('insert into chat_conversations(workspace_id,site_id,visitor_id,page_url) values ($1,$2,$3,$4) returning *', [site.workspace_id, site.id, visitorId, b.data.pageUrl || null])).rows[0];
        if (conv.messages >= 60) return { full: true };
        const history = (await c.query('select role, text from chat_messages where conversation_id=$1 order by created_at desc limit 8', [conv.id])).rows.reverse();
        const profile = (await c.query("select profile from business_profiles where id=$1", [site.profile_id])).rows[0]?.profile;
        return { conv, history, profile };
      });
      if (ctx.capped || ctx.full) return res.status(429).json({ error: ctx.capped ? 'busy' : 'conversation_too_long', reply: REPLIES.busy });
      if (!ctx.profile) return res.status(503).json({ error: 'unavailable' });

      let a;
      try { a = await answerVisitor({ site, profile: ctx.profile, history: ctx.history, text, workspaceId: site.workspace_id }); }
      catch { a = { reply: REPLIES.busy, answered: null, handoff: false, sources: [], generator: 'error', flags: [] }; }

      await withWorkspace(site.workspace_id, async (c) => {
        await c.query("insert into chat_messages(workspace_id,conversation_id,role,text) values ($1,$2,'visitor',$3)", [site.workspace_id, ctx.conv.id, text]);
        await c.query("insert into chat_messages(workspace_id,conversation_id,role,text,answered,meta) values ($1,$2,'assistant',$3,$4,$5)",
          [site.workspace_id, ctx.conv.id, a.reply, a.answered, JSON.stringify({ sources: a.sources, generator: a.generator, flags: a.flags, handoff: a.handoff })]);
        await c.query('update chat_conversations set messages=messages+2, last_at=now() where id=$1', [ctx.conv.id]);
      });
      res.json({ conversationId: ctx.conv.id, reply: a.reply, handoff: !!a.handoff, sources: a.sources });
    } catch (e) { next(e); }
  });

  r.post('/lead', async (req, res, next) => {
    try {
      const b = z.object({ key: z.string().max(80), visitorId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), conversationId: id,
        name: z.string().trim().max(120).optional(), email: z.string().trim().email().max(200).optional(), phone: z.string().trim().regex(/^\+?[\d\s().-]{7,25}$/).optional(),
        message: z.string().trim().max(1000).optional(), website: z.string().max(200).optional() }).safeParse(req.body);
      if (!b.success) { cors(req, res, await siteByKey(req.body?.key)); return res.status(400).json({ error: 'invalid_request' }); }
      const site = await gate(req, res, b.data.key);
      if (!site) return;
      if (!allow(`lead:${site.id}:${ip(req)}`, 5, 600_000)) return res.status(429).json({ error: 'slow_down' });
      if (b.data.website) return res.status(201).json({ ok: true });   // hidden field only a bot fills in
      if (!b.data.email && !b.data.phone) return res.status(400).json({ error: 'contact_required', detail: 'an email or a phone number' });
      const ok = await withWorkspace(site.workspace_id, async (c) => {
        const conv = (await c.query('select id from chat_conversations where id=$1 and site_id=$2 and visitor_id=$3', [b.data.conversationId, site.id, b.data.visitorId])).rows[0];
        if (!conv) return false;
        await c.query(`insert into chat_leads(workspace_id,site_id,conversation_id,name,email,phone,message) values ($1,$2,$3,$4,$5,$6,$7)
          on conflict (conversation_id) do update set name=excluded.name, email=excluded.email, phone=excluded.phone, message=excluded.message`,
          [site.workspace_id, site.id, conv.id, b.data.name || null, b.data.email?.toLowerCase() || null, b.data.phone || null, b.data.message || null]);
        return true;
      });
      ok ? res.status(201).json({ ok: true }) : res.status(404).json({ error: 'conversation_not_found' });
    } catch (e) { next(e); }
  });

  app.use('/chat', r);
}
