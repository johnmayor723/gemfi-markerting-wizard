import { z } from 'zod';
import { withWorkspace } from '../db.js';
import { enqueueJob } from '../jobs.js';
import { searchProfile } from '../profile.js';
import { assertSafeUrl } from '../crawl/fetch.js';

const UUID = /^[0-9a-f-]{36}$/;

export function profileRoutes(v1) {
  v1.post('/profiles', async (req, res, next) => {
    try {
      const { url } = z.object({ url: z.string().url().max(500) }).parse(req.body);
      try { await assertSafeUrl(url); } catch (e) { return res.status(400).json({ error: 'url_not_allowed', detail: e.message }); }
      const row = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('insert into business_profiles(workspace_id,source_url) values ($1,$2) returning id,source_url,status,created_at',
          [req.workspaceId, url])).rows[0]);
      const job = await enqueueJob(req.workspaceId, 'profile.build', { profileId: row.id, url });
      res.status(202).json({ profile: row, jobId: job.id });
    } catch (e) { next(e); }
  });

  v1.get('/profiles', async (req, res, next) => {
    try {
      const rows = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query("select id,source_url,status,profile->'name'->>'value' as name,rating,created_at,updated_at from business_profiles order by created_at desc limit 100")).rows);
      res.json({ profiles: rows });
    } catch (e) { next(e); }
  });

  v1.get('/profiles/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const row = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('select id,source_url,status,profile,error,rating,rating_note,created_at,updated_at from business_profiles where id=$1', [req.params.id])).rows[0]);
      row ? res.json(row) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  // The owner's verdict on the generated profile: 1 (wrong) to 5 (exactly right).
  v1.patch('/profiles/:id/rating', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const b = z.object({ rating: z.number().int().min(1).max(5), note: z.string().max(500).optional() }).parse(req.body);
      const row = await withWorkspace(req.workspaceId, async (c) => (await c.query(
        "update business_profiles set rating=$2, rating_note=$3, rated_at=now() where id=$1 and status='ready' returning id, rating, rating_note", [req.params.id, b.rating, b.note || null])).rows[0]);
      row ? res.json(row) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  v1.get('/profiles/:id/search', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const q = z.string().min(2).max(300).parse(req.query.q);
      const exists = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query('select 1 from business_profiles where id=$1', [req.params.id])).rowCount);
      if (!exists) return res.status(404).json({ error: 'not_found' });
      res.json({ results: await searchProfile({ workspaceId: req.workspaceId, profileId: req.params.id, query: q }) });
    } catch (e) { next(e); }
  });
}
