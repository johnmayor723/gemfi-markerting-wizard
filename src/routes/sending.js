import express from 'express';
import { z } from 'zod';
import { pool, withWorkspace } from '../db.js';
import { config } from '../config.js';
import { newDkimKey, dnsRecords, verifyDomain } from '../mail/dns.js';
import { encrypt, readUnsubToken } from '../mail/crypto.js';
import { queueMessages, globalOptOut } from '../mail/send.js';
import { dailyCap } from '../mail/limits.js';
import { ingestRaw } from '../mail/inbound.js';
import { CATEGORIES } from '../mail/classify.js';

const UUID = /^[0-9a-f-]{36}$/;
let resolver; // tests replace this to avoid real DNS
export const setResolver = (r) => { resolver = r; };

const publicDomain = (d) => {
  const { dkim_private_enc, imap_enc, ...rest } = d;
  return { ...rest, hasMailbox: !!imap_enc, records: dnsRecords(d) };
};

export function sendingRoutes(v1) {
  v1.post('/sending-domains', async (req, res, next) => {
    try {
      const b = z.object({
        domain: z.string().min(4).max(200).regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i),
        fromEmail: z.string().email(), fromName: z.string().min(1).max(100),
        postalAddress: z.string().min(10).max(300),
        timezone: z.string().max(60).default('Africa/Lagos'),
        dailyCapMax: z.number().int().min(1).max(1000).default(100),
        imap: z.object({ host: z.string(), port: z.number().int().optional(), user: z.string(), pass: z.string(), secure: z.boolean().optional() }).optional(),
      }).parse(req.body);
      const domain = b.domain.toLowerCase();
      if (!b.fromEmail.toLowerCase().endsWith(`@${domain}`)) return res.status(400).json({ error: 'from_email_must_use_domain' });
      try { new Intl.DateTimeFormat('en', { timeZone: b.timezone }); } catch { return res.status(400).json({ error: 'bad_timezone' }); }
      const k = newDkimKey();
      const row = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query(
          `insert into sending_domains(workspace_id,domain,from_email,from_name,postal_address,timezone,dkim_selector,dkim_public,dkim_private_enc,imap_enc,daily_cap_max)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (workspace_id,domain) do nothing returning *`,
          [req.workspaceId, domain, b.fromEmail.toLowerCase(), b.fromName, b.postalAddress, b.timezone, k.selector, k.publicB64, k.privateEnc,
            b.imap ? encrypt(JSON.stringify(b.imap)) : null, b.dailyCapMax])).rows[0]);
      if (!row) return res.status(409).json({ error: 'domain_already_added' });
      res.status(201).json(publicDomain(row));
    } catch (e) { next(e); }
  });

  v1.get('/sending-domains', async (req, res, next) => {
    try {
      const rows = await withWorkspace(req.workspaceId, async (c) => (await c.query('select * from sending_domains order by created_at')).rows);
      res.json({ domains: rows.map(publicDomain) });
    } catch (e) { next(e); }
  });

  v1.post('/sending-domains/:id/verify', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const out = await withWorkspace(req.workspaceId, async (c) => {
        const d = (await c.query('select * from sending_domains where id=$1', [req.params.id])).rows[0];
        if (!d) return null;
        const v = await verifyDomain(d, resolver);
        if (v.ok && d.status === 'pending') await c.query("update sending_domains set status='verified', verified_at=now(), checks=$2 where id=$1", [d.id, JSON.stringify(v.checks)]);
        else await c.query('update sending_domains set checks=$2 where id=$1', [d.id, JSON.stringify(v.checks)]);
        return { ok: v.ok, checks: v.checks, status: v.ok && d.status === 'pending' ? 'verified' : d.status };
      });
      out ? res.json(out) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  v1.post('/sending-domains/:id/pause', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const n = await withWorkspace(req.workspaceId, async (c) => (await c.query("update sending_domains set status='paused', paused_reason='paused by you' where id=$1 and status='verified'", [req.params.id])).rowCount);
      res.status(n ? 200 : 404).json({ paused: n === 1 });
    } catch (e) { next(e); }
  });
  v1.post('/sending-domains/:id/resume', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const n = await withWorkspace(req.workspaceId, async (c) => (await c.query("update sending_domains set status='verified', paused_reason=null where id=$1 and status='paused' and verified_at is not null", [req.params.id])).rowCount);
      res.status(n ? 200 : 404).json({ resumed: n === 1 });
    } catch (e) { next(e); }
  });

  v1.post('/send', async (req, res, next) => {
    try {
      const b = z.object({ profileId: z.string().regex(UUID), draftIds: z.array(z.string().regex(UUID)).max(200).optional(), domainId: z.string().regex(UUID).optional() }).parse(req.body);
      const r = await queueMessages({ workspaceId: req.workspaceId, ...b });
      if (r.error) return res.status(409).json(r);
      res.json(r);
    } catch (e) { next(e); }
  });

  v1.get('/send/stats', async (req, res, next) => {
    try {
      const out = await withWorkspace(req.workspaceId, async (c) => {
        const domains = (await c.query('select * from sending_domains order by created_at')).rows;
        const counts = (await c.query('select domain_id, status, count(*)::int n from messages group by 1,2')).rows;
        return domains.map((d) => {
          const by = Object.fromEntries(counts.filter((x) => x.domain_id === d.id).map((x) => [x.status, x.n]));
          const sent = (by.sent || 0) + (by.dry_run || 0);
          const denom = sent + (by.bounced || 0) + (by.complained || 0);
          return { domain: d.domain, status: d.status, pausedReason: d.paused_reason, todaysLimit: dailyCap(d), counts: by,
            bounceRate: denom ? +((by.bounced || 0) / denom).toFixed(3) : 0, complaintRate: denom ? +((by.complained || 0) / denom).toFixed(4) : 0 };
        });
      });
      res.json({ domains: out });
    } catch (e) { next(e); }
  });

  v1.get('/messages', async (req, res, next) => {
    try {
      const q = z.object({ status: z.enum(['queued', 'sent', 'dry_run', 'failed', 'bounced', 'complained', 'blocked']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
      const rows = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('select id, to_email, subject, status, attempts, last_error, sent_at, created_at from messages where ($1::text is null or status=$1) order by created_at desc limit $2', [q.status ?? null, q.limit])).rows);
      res.json({ messages: rows });
    } catch (e) { next(e); }
  });

  v1.get('/replies', async (req, res, next) => {
    try {
      const q = z.object({ category: z.enum(CATEGORIES.concat(['bounce', 'complaint'])).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
      const rows = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query(`select r.id, r.from_email, r.subject, r.body_text, r.category, r.category_by, r.confidence, r.received_at, r.lead_id, l.name as lead_name
                        from replies r left join leads l on l.id = r.lead_id where ($1::text is null or r.category=$1) order by r.received_at desc limit $2`, [q.category ?? null, q.limit])).rows);
      res.json({ replies: rows });
    } catch (e) { next(e); }
  });

  // The client fixes a wrong category; the correction is kept so the sorter can learn from it later.
  v1.patch('/replies/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const { category } = z.object({ category: z.enum(CATEGORIES) }).parse(req.body);
      const n = await withWorkspace(req.workspaceId, async (c) => (await c.query("update replies set category=$2, category_by='client', confidence=1 where id=$1", [req.params.id, category])).rowCount);
      res.status(n ? 200 : 404).json({ updated: n === 1 });
    } catch (e) { next(e); }
  });

  // For mail services that forward replies: post the raw email (message/rfc822 or text/plain).
  v1.post('/inbound/raw', express.raw({ type: () => true, limit: '2mb' }), async (req, res, next) => {
    try {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'empty_body' });
      res.status(201).json(await ingestRaw({ workspaceId: req.workspaceId, raw: req.body }));
    } catch (e) { next(e); }
  });
}

// Public unsubscribe page. GET shows a button (so link scanners don't unsubscribe people);
// POST is the one-click form that mail apps use.
export function unsubscribeRoutes(app) {
  const page = (msg, form = '') => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribe</title><body style="font-family:sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><p>${msg}</p>${form}`;
  const resolve = async (token) => {
    const id = readUnsubToken(token);
    const [ws, msgId] = String(id || '').split('.');
    if (!/^[0-9a-f-]{36}$/.test(ws || '') || !/^[0-9a-f-]{36}$/.test(msgId || '')) return null;
    return withWorkspace(ws, async (c) => (await c.query('select to_email from messages where id=$1', [msgId])).rows[0]?.to_email || null);
  };
  app.get('/u/:token', async (req, res, next) => {
    try {
      const to = await resolve(req.params.token);
      if (!to) return res.status(404).send(page('This link is not valid.'));
      res.send(page('Stop emails to this address?', `<form method="post"><button type="submit" style="font-size:1rem;padding:.6rem 1rem">Unsubscribe</button></form>`));
    } catch (e) { next(e); }
  });
  app.post('/u/:token', async (req, res, next) => {
    try {
      const to = await resolve(req.params.token);
      if (!to) return res.status(404).send(page('This link is not valid.'));
      await globalOptOut('email', to.toLowerCase(), 'unsubscribed by link');
      res.send(page('You have been unsubscribed and will not be contacted again.'));
    } catch (e) { next(e); }
  });
}
