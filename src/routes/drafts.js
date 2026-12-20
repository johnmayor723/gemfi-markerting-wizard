import { z } from 'zod';
import { withWorkspace } from '../db.js';
import { enqueueJob } from '../jobs.js';
import { validateDraft, hasBlock } from '../drafts/validate.js';
import { suppressedBy } from '../leads/discover.js';

const UUID = /^[0-9a-f-]{36}$/;
const COLS = `d.id, d.profile_id, d.lead_id, d.channel, d.subject, d.body, d.original_subject, d.original_body, d.edited,
  d.facts, d.claims, d.flags, d.generator, d.status, d.reject_reason, d.created_at, d.decided_at,
  l.name as lead_name, l.domain as lead_domain, l.score as lead_score, l.emails as lead_emails`;

// The approval screen shows each claim with the page it came from.
const present = (r) => {
  const byId = Object.fromEntries(r.facts.map((f) => [f.id, f]));
  return {
    ...r,
    claims: r.claims.map((c) => ({ text: c.text, sources: c.facts.map((id) => ({ fact: byId[id]?.text, url: byId[id]?.source })) })),
    blocked: hasBlock(r.flags),
  };
};

export function draftRoutes(v1) {
  v1.post('/drafts/generate', async (req, res, next) => {
    try {
      const b = z.object({
        profileId: z.string().regex(UUID),
        leadIds: z.array(z.string().regex(UUID)).min(1).max(50).optional(),
        top: z.number().int().min(1).max(50).optional(),
        minScore: z.number().int().min(0).max(100).default(0),
        channel: z.enum(['email', 'dm']).default('email'),
        tone: z.enum(['friendly', 'formal', 'direct']).default('friendly'),
        instruction: z.string().max(300).optional(),
      }).refine((x) => x.leadIds || x.top, { message: 'give leadIds or top' }).parse(req.body);
      let ids = b.leadIds;
      if (!ids) {
        ids = await withWorkspace(req.workspaceId, async (c) =>
          (await c.query(`select id from leads where profile_id=$1 and status in ('new','approved') and score >= $2 order by score desc limit $3`,
            [b.profileId, b.minScore, b.top])).rows.map((r) => r.id));
        if (!ids.length) return res.status(409).json({ error: 'no_matching_leads' });
      }
      const job = await enqueueJob(req.workspaceId, 'drafts.generate', { profileId: b.profileId, leadIds: ids, channel: b.channel, tone: b.tone, instruction: b.instruction });
      res.status(202).json({ jobId: job.id, leads: ids.length });
    } catch (e) { next(e); }
  });

  v1.get('/drafts/stats', async (req, res, next) => {
    try {
      const profileId = z.string().regex(UUID).parse(req.query.profileId);
      const r = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query(`select count(*) filter (where status='pending')::int pending,
          count(*) filter (where status='approved')::int approved,
          count(*) filter (where status='approved' and not edited)::int approved_unedited,
          count(*) filter (where status='rejected')::int rejected from drafts where profile_id=$1`, [profileId])).rows[0]);
      const decided = r.approved + r.rejected;
      res.json({ ...r, decided, approvedUneditedRate: decided ? +(r.approved_unedited / decided).toFixed(2) : null });
    } catch (e) { next(e); }
  });

  // The approval queue: best leads first.
  v1.get('/drafts', async (req, res, next) => {
    try {
      const q = z.object({
        profileId: z.string().regex(UUID),
        status: z.enum(['pending', 'approved', 'rejected', 'superseded']).default('pending'),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      }).parse(req.query);
      const rows = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query(`select ${COLS} from drafts d join leads l on l.id=d.lead_id where d.profile_id=$1 and d.status=$2
                        order by l.score desc nulls last, d.created_at limit $3`, [q.profileId, q.status, q.limit])).rows);
      res.json({ drafts: rows.map(present) });
    } catch (e) { next(e); }
  });

  v1.get('/drafts/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const row = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query(`select ${COLS} from drafts d join leads l on l.id=d.lead_id where d.id=$1`, [req.params.id])).rows[0]);
      row ? res.json(present(row)) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  // Edit before approving. The checks run again on the new text.
  v1.patch('/drafts/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const b = z.object({ subject: z.string().max(200).nullable().optional(), body: z.string().min(1).max(5000).optional() }).parse(req.body);
      const out = await withWorkspace(req.workspaceId, async (c) => {
        const d = (await c.query("select * from drafts where id=$1 and status='pending' for update", [req.params.id])).rows[0];
        if (!d) return null;
        const subject = b.subject !== undefined ? b.subject : d.subject;
        const body = b.body ?? d.body;
        const flags = validateDraft({ subject, body, claims: d.claims, facts: d.facts }, d.ctx);
        const edited = subject !== d.original_subject || body !== d.original_body;
        await c.query('update drafts set subject=$2, body=$3, flags=$4, edited=$5 where id=$1', [d.id, subject, body, JSON.stringify(flags), edited]);
        return { id: d.id, edited, flags, blocked: hasBlock(flags) };
      });
      out ? res.json(out) : res.status(404).json({ error: 'not_found_or_not_pending' });
    } catch (e) { next(e); }
  });

  v1.post('/drafts/:id/approve', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const out = await withWorkspace(req.workspaceId, async (c) => {
        const d = (await c.query("select * from drafts where id=$1 and status='pending' for update", [req.params.id])).rows[0];
        if (!d) return { code: 404, body: { error: 'not_found_or_not_pending' } };
        const lead = (await c.query('select name,domain,emails,phones,status from leads where id=$1', [d.lead_id])).rows[0];
        const dnc = (await c.query('select kind, value from do_not_contact')).rows;
        const why = lead.status === 'suppressed' ? 'lead is suppressed' : lead.status === 'rejected' ? 'lead was rejected' : suppressedBy({ ...lead }, dnc);
        if (why) return { code: 409, body: { error: 'lead_not_contactable', detail: String(why) } };
        const flags = validateDraft(d, d.ctx);
        if (hasBlock(flags)) return { code: 409, body: { error: 'fix_flags_first', flags } };
        await c.query("update drafts set status='approved', decided_at=now(), decided_by_key=$2, flags=$3 where id=$1", [d.id, req.keyId, JSON.stringify(flags)]);
        return { code: 200, body: { approved: true, edited: d.edited } };
      });
      res.status(out.code).json(out.body);
    } catch (e) { next(e); }
  });

  v1.post('/drafts/:id/reject', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const { reason } = z.object({ reason: z.string().max(300).optional() }).parse(req.body ?? {});
      const n = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query("update drafts set status='rejected', decided_at=now(), decided_by_key=$2, reject_reason=$3 where id=$1 and status='pending'",
          [req.params.id, req.keyId, reason ?? null])).rowCount);
      res.status(n ? 200 : 404).json({ rejected: n === 1 });
    } catch (e) { next(e); }
  });

  v1.post('/drafts/:id/regenerate', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const { instruction, tone } = z.object({ instruction: z.string().max(300).optional(), tone: z.enum(['friendly', 'formal', 'direct']).optional() }).parse(req.body ?? {});
      const d = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query("select profile_id, lead_id, channel from drafts where id=$1 and status='pending'", [req.params.id])).rows[0]);
      if (!d) return res.status(404).json({ error: 'not_found_or_not_pending' });
      const job = await enqueueJob(req.workspaceId, 'drafts.generate',
        { profileId: d.profile_id, leadIds: [d.lead_id], channel: d.channel, tone: tone || 'friendly', instruction, replaces: req.params.id });
      res.status(202).json({ jobId: job.id });
    } catch (e) { next(e); }
  });
}
