import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { z } from 'zod';
import { pool, withWorkspace } from './db.js';
import { newApiKey, requireAdmin, requireWorkspace } from './auth.js';
import { enqueueJob } from './jobs.js';
import { profileRoutes } from './routes/profiles.js';
import { leadRoutes, adminDncRoutes } from './routes/leads.js';
import { draftRoutes } from './routes/drafts.js';
import { sendingRoutes, unsubscribeRoutes } from './routes/sending.js';
import { socialRoutes } from './routes/social.js';
import { chatAdminRoutes, chatPublicRoutes } from './routes/chat.js';
import { tasks } from './router/index.js';
import { allow } from './chat/limits.js';
import { track } from './docs/track.js';
import { openapi } from './docs/routes.js';
import { config } from './config.js';
import { connection } from './queue.js';

const web = (f) => fs.readFileSync(fileURLToPath(new URL(`./web/${f}`, import.meta.url)), 'utf8');
const PAGES = { 'app.html': web('app.html'), 'docs.html': web('docs.html') };
const ASSETS = { 'app.js': ['application/javascript', web('app.js')], 'docs.js': ['application/javascript', web('docs.js')], 'app.css': ['text/css', web('app.css')] };
// Pages that handle an API key get a strict policy: only our own files, no inline script, no framing.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const WIDGET = fs.readFileSync(fileURLToPath(new URL('./chat/widget.js', import.meta.url)), 'utf8');

export const JOB_TYPES = ['echo', 'model.test'];

export function createApp() {
  const app = express();
  track(app, '');
  app.use(express.json({ limit: '256kb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));
  // For load balancers and uptime monitors: is the database and the queue reachable?
  app.get('/health/ready', async (_req, res) => {
    const out = { db: false, redis: false };
    try { await pool.query('select 1'); out.db = true; } catch { /* reported below */ }
    try { out.redis = (await connection.ping()) === 'PONG'; } catch { /* reported below */ }
    res.status(out.db && out.redis ? 200 : 503).json({ ok: out.db && out.redis, ...out });
  });

  // Admin only: create a client workspace and its first API key (shown once).
  app.post('/v1/workspaces', requireAdmin, async (req, res, next) => {
    try {
      const body = z.object({ name: z.string().min(1).max(200), keyLabel: z.string().max(100).optional() }).parse(req.body);
      const { rows } = await pool.query('insert into workspaces(name) values ($1) returning id, name, created_at', [body.name]);
      const ws = rows[0];
      const k = newApiKey();
      await withWorkspace(ws.id, (c) =>
        c.query('insert into api_keys(workspace_id, label, prefix, key_hash) values ($1,$2,$3,$4)',
          [ws.id, body.keyLabel || 'default', k.prefix, k.hash]));
      res.status(201).json({ workspace: ws, apiKey: k.key });
    } catch (e) { next(e); }
  });

  const v1 = track(express.Router(), '/v1');
  v1.use(requireWorkspace);
  v1.use((req, res, next) => (allow(`api:${req.keyId}`, config.apiRatePerMin, 60_000) ? next() : res.status(429).json({ error: 'rate_limited' })));

  v1.get('/workspace', async (req, res, next) => {
    try {
      const { rows } = await pool.query('select id, name, created_at from workspaces where id=$1', [req.workspaceId]);
      res.json(rows[0]);
    } catch (e) { next(e); }
  });

  v1.get('/keys', async (req, res, next) => {
    try {
      const rows = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('select id, label, prefix, created_at, last_used_at, revoked_at from api_keys order by created_at')).rows);
      res.json({ keys: rows });
    } catch (e) { next(e); }
  });

  v1.post('/keys', async (req, res, next) => {
    try {
      const body = z.object({ label: z.string().min(1).max(100) }).parse(req.body);
      const k = newApiKey();
      const row = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('insert into api_keys(workspace_id,label,prefix,key_hash) values ($1,$2,$3,$4) returning id,label,prefix,created_at',
          [req.workspaceId, body.label, k.prefix, k.hash])).rows[0]);
      res.status(201).json({ key: row, apiKey: k.key });
    } catch (e) { next(e); }
  });

  v1.delete('/keys/:id', async (req, res, next) => {
    try {
      const n = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('update api_keys set revoked_at=now() where id=$1 and revoked_at is null', [req.params.id])).rowCount);
      res.status(n ? 200 : 404).json({ revoked: n === 1 });
    } catch (e) { next(e); }
  });

  v1.post('/jobs', async (req, res, next) => {
    try {
      const body = z.object({ type: z.enum(JOB_TYPES), payload: z.record(z.any()).default({}) }).parse(req.body);
      const job = await enqueueJob(req.workspaceId, body.type, body.payload);
      res.status(202).json(job);
    } catch (e) { next(e); }
  });

  v1.get('/jobs/:id', async (req, res, next) => {
    try {
      if (!/^[0-9a-f-]{36}$/.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const row = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('select id,type,status,result,error,created_at,started_at,finished_at from jobs where id=$1', [req.params.id])).rows[0]);
      row ? res.json(row) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  // Spend so far, by task, so cost per lead can be worked out later.
  v1.get('/usage', async (req, res, next) => {
    try {
      const rows = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query(`select task, count(*)::int calls, sum(input_tokens)::int input_tokens,
                        sum(output_tokens)::int output_tokens, sum(cost_usd)::float cost_usd
                        from model_calls group by task order by task`)).rows);
      res.json({ tasks: tasks(), usage: rows });
    } catch (e) { next(e); }
  });

  profileRoutes(v1);
  leadRoutes(v1);
  draftRoutes(v1);
  sendingRoutes(v1);
  socialRoutes(v1);
  chatAdminRoutes(v1);
  unsubscribeRoutes(app);
  chatPublicRoutes(app);
  const page = (name) => (_req, res) => { res.set({ 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' }).type('html').send(PAGES[name]); };
  app.get('/app', page('app.html'));
  app.get('/docs', page('docs.html'));
  app.get('/docs/openapi.json', (_req, res) => res.json(openapi()));
  app.get('/app/:file', (req, res) => {
    const a = ASSETS[req.params.file];
    if (!a) return res.status(404).end();
    res.set({ 'content-type': `${a[0]}; charset=utf-8`, 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache' }).send(a[1]);
  });
  app.get('/chat/widget.js', (_req, res) => { res.setHeader('content-type', 'application/javascript; charset=utf-8'); res.setHeader('cache-control', 'public, max-age=300'); res.send(WIDGET); });
  adminDncRoutes(app);
  app.use('/v1', v1);

  app.use((err, _req, res, _next) => {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'invalid_request', issues: err.issues });
    console.error(err);
    res.status(500).json({ error: 'server_error' });
  });
  return app;
}
