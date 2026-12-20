import { z } from 'zod';
import { withWorkspace, withAdmin } from '../db.js';
import { enqueueJob } from '../jobs.js';
import { requireAdmin } from '../auth.js';
import { normDnc } from '../leads/discover.js';
import { pool } from '../db.js';

const UUID = /^[0-9a-f-]{36}$/;
const DncBody = z.object({ kind: z.enum(['email', 'domain', 'phone']), value: z.string().min(3).max(200), reason: z.string().max(200).optional() });

export function leadRoutes(v1) {
  v1.post('/leads/discover', async (req, res, next) => {
    try {
      const b = z.object({
        profileId: z.string().regex(UUID),
        icp: z.string().min(3).max(500).optional(),
        maxLeads: z.number().int().min(1).max(200).default(100),
        sources: z.object({
          urls: z.array(z.string().url()).max(300).default([]),
          directories: z.array(z.string().url()).max(10).default([]),
          searchQueries: z.array(z.string().min(2).max(200)).max(10).default([]),
        }).default({}),
      }).parse(req.body);
      const ok = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query("select 1 from business_profiles where id=$1 and status='ready'", [b.profileId])).rowCount);
      if (!ok) return res.status(409).json({ error: 'profile_not_ready' });
      const job = await enqueueJob(req.workspaceId, 'leads.discover', b);
      res.status(202).json({ jobId: job.id });
    } catch (e) { next(e); }
  });

  v1.get('/leads/stats', async (req, res, next) => {
    try {
      const profileId = z.string().regex(UUID).parse(req.query.profileId);
      const r = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query(`select count(*)::int total,
          count(*) filter (where status='approved')::int approved, count(*) filter (where status='rejected')::int rejected,
          count(*) filter (where status='suppressed')::int suppressed, count(*) filter (where status='new')::int unreviewed,
          round(avg(score))::int avg_score from leads where profile_id=$1`, [profileId])).rows[0]);
      const rated = r.approved + r.rejected;
      res.json({ ...r, ratedCount: rated, relevanceRate: rated ? +(r.approved / rated).toFixed(2) : null });
    } catch (e) { next(e); }
  });

  v1.get('/leads', async (req, res, next) => {
    try {
      const q = z.object({
        profileId: z.string().regex(UUID),
        status: z.enum(['new', 'approved', 'rejected', 'suppressed']).optional(),
        minScore: z.coerce.number().int().min(0).max(100).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
        offset: z.coerce.number().int().min(0).default(0),
      }).parse(req.query);
      const rows = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query(
          `select id,name,domain,url,emails,phones,socials,description,source,source_url,status,suppressed_by,score,score_detail,created_at
           from leads where profile_id=$1 and ($2::text is null or status=$2) and ($3::int is null or score>=$3)
           order by score desc nulls last, created_at limit $4 offset $5`,
          [q.profileId, q.status ?? null, q.minScore ?? null, q.limit, q.offset])).rows);
      res.json({ leads: rows });
    } catch (e) { next(e); }
  });

  v1.get('/leads/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const row = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('select id,name,domain,url,emails,phones,socials,description,source,source_url,status,suppressed_by,score,score_detail from leads where id=$1', [req.params.id])).rows[0]);
      row ? res.json(row) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  // The client rates a lead; the share of approved leads is the relevance measure.
  v1.patch('/leads/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const { status } = z.object({ status: z.enum(['approved', 'rejected', 'new']) }).parse(req.body);
      const n = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query("update leads set status=$2 where id=$1 and status <> 'suppressed'", [req.params.id, status])).rowCount);
      res.status(n ? 200 : 404).json({ updated: n === 1 });
    } catch (e) { next(e); }
  });

  // This client's own do-not-contact entries (they apply to this client's leads only).
  v1.get('/dnc', async (req, res, next) => {
    try {
      const rows = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('select id, kind, value, reason, (workspace_id is null) as global, created_at from do_not_contact order by created_at desc limit 500')).rows);
      res.json({ entries: rows });
    } catch (e) { next(e); }
  });

  v1.post('/dnc', async (req, res, next) => {
    try {
      const b = DncBody.parse(req.body);
      const value = normDnc(b.kind, b.value);
      const n = await withWorkspace(req.workspaceId, async (c) => {
        const r = await c.query('insert into do_not_contact(workspace_id,kind,value,reason) values ($1,$2,$3,$4) on conflict do nothing', [req.workspaceId, b.kind, value, b.reason ?? null]);
        // leads already held for this client are suppressed straight away
        if (b.kind === 'email') await c.query("update leads set status='suppressed', suppressed_by=$2 where status<>'suppressed' and emails @> $1::jsonb", [JSON.stringify([{ value }]), `email ${value}`]);
        if (b.kind === 'domain') await c.query("update leads set status='suppressed', suppressed_by=$2 where status<>'suppressed' and domain=$1", [value, `domain ${value}`]);
        return r.rowCount;
      });
      res.status(201).json({ added: n === 1, value });
    } catch (e) { next(e); }
  });

  v1.delete('/dnc/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const n = await withWorkspace(req.workspaceId, async (c) => (await c.query('delete from do_not_contact where id=$1', [req.params.id])).rowCount);
      res.status(n ? 200 : 404).json({ removed: n === 1 });
    } catch (e) { next(e); }
  });
}

// Platform-wide entries (unsubscribes, legal requests) apply to every client.
export function adminDncRoutes(app) {
  app.post('/v1/admin/dnc', requireAdmin, async (req, res, next) => {
    try {
      const b = DncBody.parse(req.body);
      const value = normDnc(b.kind, b.value);
      const n = await withAdmin(async (c) =>
        (await c.query('insert into do_not_contact(workspace_id,kind,value,reason) values (null,$1,$2,$3) on conflict do nothing', [b.kind, value, b.reason ?? null])).rowCount);
      // reach leads other clients already hold, and mail already queued
      const reached = b.kind === 'phone' ? 0 : (await pool.query('select apply_global_dnc($1,$2) as n', [b.kind, value])).rows[0].n;
      res.status(201).json({ added: n === 1, value, global: true, leadsSuppressed: reached });
    } catch (e) { next(e); }
  });
}
