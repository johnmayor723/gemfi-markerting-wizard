import { z } from 'zod';
import { withWorkspace } from '../db.js';
import { enqueueJob } from '../jobs.js';
import { encrypt } from '../mail/crypto.js';
import { adapterFor } from '../social/adapters.js';
import { loadProfile, allowedContacts } from '../social/daily.js';
import { validateDraft, hasBlock } from '../drafts/validate.js';

const UUID = /^[0-9a-f-]{36}$/;
const id = z.string().regex(UUID);
const clean = (a) => { const { token_enc, ...rest } = a; return { ...rest, connected: !!token_enc }; };
const handleOf = (platform, raw) => {
  const h = String(raw).trim();
  if (platform === 'web') return new URL(h).href;
  const m = h.match(/(?:instagram\.com|facebook\.com|twitter\.com|x\.com)\/([^/?#]+)/i);
  return (m ? m[1] : h).replace(/^@/, '').toLowerCase();
};

export function socialRoutes(v1) {
  const insertAccount = (c, workspaceId, b) => c.query(
    `insert into social_accounts(workspace_id,profile_id,lead_id,platform,role,handle,url,platform_user_id,token_enc,status,allow_ai_replies,daily_draft_cap,daily_post_cap,timezone)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) on conflict do nothing returning *`,
    [workspaceId, b.profileId || null, b.leadId || null, b.platform, b.role, b.handle, b.url || null, b.platformUserId || null,
      b.accessToken ? encrypt(b.accessToken) : null, b.status, !!b.allowAiReplies, b.dailyDraftCap ?? 10, b.dailyPostCap ?? 10, b.timezone || 'Africa/Lagos']);

  v1.post('/social/accounts', async (req, res, next) => {
    try {
      const b = z.object({
        platform: z.enum(['instagram', 'facebook', 'x', 'web']), role: z.enum(['own', 'watch']),
        handle: z.string().min(1).max(300), url: z.string().url().optional(),
        profileId: id.optional(), leadId: id.optional(), platformUserId: z.string().max(100).optional(),
        accessToken: z.string().min(10).max(2000).optional(), allowAiReplies: z.boolean().optional(),
        dailyDraftCap: z.number().int().min(1).max(100).optional(), dailyPostCap: z.number().int().min(1).max(100).optional(),
        timezone: z.string().max(60).optional(),
      }).parse(req.body);
      if (b.role === 'own' && b.platform === 'web') return res.status(400).json({ error: 'web feeds can only be watched, not owned' });
      if (b.role === 'watch' && b.platform === 'facebook') return res.status(400).json({ error: 'unsupported', detail: 'Facebook only lets approved apps read other pages. Watch their website feed instead (platform "web").' });
      if (b.platform !== 'web' && !b.platformUserId && (b.role === 'own' || b.platform === 'x')) return res.status(400).json({ error: 'platformUserId_required', detail: 'the Instagram user id, Facebook page id or X user id' });
      let handle;
      try { handle = handleOf(b.platform, b.handle); } catch { return res.status(400).json({ error: 'invalid_handle' }); }
      const connected = b.role === 'watch' || !!b.accessToken;
      const row = await withWorkspace(req.workspaceId, async (c) => (await insertAccount(c, req.workspaceId, { ...b, handle, status: connected ? 'active' : 'needs_connection' })).rows[0]);
      if (!row) return res.status(409).json({ error: 'already_added' });
      res.status(201).json(clean(row));
    } catch (e) { next(e); }
  });

  // Suggest the client's own accounts from the links found on its website.
  v1.post('/social/accounts/from-profile', async (req, res, next) => {
    try {
      const { profileId } = z.object({ profileId: id }).parse(req.body);
      const out = await withWorkspace(req.workspaceId, async (c) => {
        const p = (await c.query("select profile from business_profiles where id=$1 and status='ready'", [profileId])).rows[0]?.profile;
        if (!p) return null;
        const made = [];
        for (const [platform, s] of Object.entries(p.socials || {})) {
          if (!['instagram', 'facebook', 'x'].includes(platform)) continue;
          const r = await insertAccount(c, req.workspaceId, { platform, role: 'own', handle: handleOf(platform, s.value), url: s.value, profileId, status: 'needs_connection' });
          if (r.rows[0]) made.push(clean(r.rows[0]));
        }
        return made;
      });
      if (!out) return res.status(404).json({ error: 'profile_not_ready' });
      res.status(201).json({ added: out, note: 'Connect each one with an access token before it can be read.' });
    } catch (e) { next(e); }
  });

  // Watch the websites (blog or news feed) of the best leads.
  v1.post('/social/accounts/from-leads', async (req, res, next) => {
    try {
      const b = z.object({ profileId: id, minScore: z.number().int().min(0).max(100).default(50), limit: z.number().int().min(1).max(25).default(10) }).parse(req.body);
      const out = await withWorkspace(req.workspaceId, async (c) => {
        const leads = (await c.query("select id, url from leads where profile_id=$1 and status in ('new','approved') and score >= $2 order by score desc limit $3", [b.profileId, b.minScore, b.limit])).rows;
        const made = [];
        for (const l of leads) {
          const r = await insertAccount(c, req.workspaceId, { platform: 'web', role: 'watch', handle: new URL(l.url).href, url: l.url, profileId: b.profileId, leadId: l.id, status: 'active', dailyDraftCap: 3 });
          if (r.rows[0]) made.push(clean(r.rows[0]));
        }
        return made;
      });
      res.status(201).json({ added: out });
    } catch (e) { next(e); }
  });

  v1.get('/social/accounts', async (req, res, next) => {
    try {
      const rows = await withWorkspace(req.workspaceId, async (c) => (await c.query('select * from social_accounts order by created_at')).rows);
      res.json({ accounts: rows.map(clean) });
    } catch (e) { next(e); }
  });

  v1.patch('/social/accounts/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const b = z.object({
        status: z.enum(['active', 'paused']).optional(), accessToken: z.string().min(10).max(2000).optional(), allowAiReplies: z.boolean().optional(),
        dailyDraftCap: z.number().int().min(1).max(100).optional(), dailyPostCap: z.number().int().min(1).max(100).optional(), timezone: z.string().max(60).optional(),
      }).parse(req.body);
      const row = await withWorkspace(req.workspaceId, async (c) => (await c.query(
        `update social_accounts set status=coalesce($2, case when $3::text is not null and status='needs_connection' then 'active' when $3::text is not null and status='error' then 'active' else status end),
           token_enc=coalesce($3, token_enc), allow_ai_replies=coalesce($4, allow_ai_replies), daily_draft_cap=coalesce($5, daily_draft_cap),
           daily_post_cap=coalesce($6, daily_post_cap), timezone=coalesce($7, timezone),
           last_error = case when $3::text is not null then null else last_error end,
           last_polled_at = case when $3::text is not null then null else last_polled_at end
         where id=$1 returning *`,
        [req.params.id, b.status ?? null, b.accessToken ? encrypt(b.accessToken) : null, b.allowAiReplies ?? null, b.dailyDraftCap ?? null, b.dailyPostCap ?? null, b.timezone ?? null])).rows[0]);
      row ? res.json(clean(row)) : res.status(404).json({ error: 'not_found' });
    } catch (e) { next(e); }
  });

  v1.delete('/social/accounts/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const n = await withWorkspace(req.workspaceId, async (c) => (await c.query('delete from social_accounts where id=$1', [req.params.id])).rowCount);
      res.status(n ? 200 : 404).json({ deleted: n === 1 });
    } catch (e) { next(e); }
  });

  // Check now instead of waiting for the daily pass.
  v1.post('/social/run', async (req, res, next) => {
    try {
      const b = z.object({ accountId: id.optional() }).parse(req.body || {});
      const ids = await withWorkspace(req.workspaceId, async (c) =>
        (await c.query("select id from social_accounts where status='active' and ($1::uuid is null or id=$1)", [b.accountId || null])).rows.map((r) => r.id));
      if (!ids.length) return res.status(409).json({ error: 'no_active_accounts' });
      const job = await enqueueJob(req.workspaceId, 'social.run', { accountIds: ids });
      res.status(202).json({ jobId: job.id, accounts: ids.length });
    } catch (e) { next(e); }
  });

  const SELECT = `a.id, a.account_id, a.kind, a.body, a.original_body, a.edited, a.flags, a.claims, a.facts, a.generator, a.status, a.reject_reason, a.error, a.created_at, a.decided_at, a.posted_at,
    s.platform, s.handle as account_handle, s.role as account_role, p.url as post_url, p.text as post_text, p.author as post_author,
    c.text as comment_text, c.author as comment_author, c.category as comment_category`;
  const FROM = `from social_actions a join social_accounts s on s.id=a.account_id join social_posts p on p.id=a.post_id left join social_comments c on c.id=a.comment_id`;
  const present = (r) => ({ ...r, blocked: hasBlock(r.flags) });

  v1.get('/social/actions', async (req, res, next) => {
    try {
      const q = z.object({ status: z.enum(['pending', 'approved', 'posted', 'manual_ready', 'manual_done', 'rejected', 'failed']).optional(), accountId: id.optional(), kind: z.enum(['reply', 'comment']).optional() }).parse(req.query);
      const rows = await withWorkspace(req.workspaceId, async (c) => (await c.query(
        `select ${SELECT} ${FROM} where ($1::text is null or a.status=$1) and ($2::uuid is null or a.account_id=$2) and ($3::text is null or a.kind=$3)
         order by case c.category when 'complaint' then 0 when 'question' then 1 else 2 end, a.created_at desc limit 200`, [q.status || null, q.accountId || null, q.kind || null])).rows);
      res.json({ actions: rows.map(present) });
    } catch (e) { next(e); }
  });

  v1.get('/social/stats', async (req, res, next) => {
    try {
      const r = await withWorkspace(req.workspaceId, async (c) => (await c.query(
        `select count(*) filter (where status='pending')::int pending, count(*) filter (where status in ('approved','manual_ready','posted','manual_done'))::int approved,
          count(*) filter (where status in ('approved','manual_ready','posted','manual_done') and not edited)::int approved_unedited,
          count(*) filter (where status='rejected')::int rejected, count(*) filter (where status='posted')::int posted,
          count(*) filter (where status='manual_ready')::int waiting_for_you, count(*) filter (where status='failed')::int failed from social_actions`)).rows[0]);
      const decided = r.approved + r.rejected;
      res.json({ ...r, decided, approvedUneditedRate: decided ? +(r.approved_unedited / decided).toFixed(2) : null });
    } catch (e) { next(e); }
  });

  v1.get('/social/comments', async (req, res, next) => {
    try {
      const rows = await withWorkspace(req.workspaceId, async (c) => (await c.query(
        `select c.id, c.account_id, c.author, c.text, c.category, c.status, c.skip_reason, c.posted_at from social_comments c order by c.fetched_at desc limit 200`)).rows);
      res.json({ comments: rows });
    } catch (e) { next(e); }
  });

  const load = async (c, workspaceId, actionId) => {
    const a = (await c.query('select * from social_actions where id=$1 for update', [actionId])).rows[0];
    if (!a) return {};
    const acct = (await c.query('select * from social_accounts where id=$1', [a.account_id])).rows[0];
    return { a, acct };
  };
  const check = async (c, a, acct, body) => {
    const profile = await loadProfile(c, acct);
    if (!profile) return [{ level: 'block', code: 'no_profile', detail: 'the business profile is not ready' }];
    return validateDraft({ subject: null, body, claims: a.claims, facts: a.facts }, { channel: 'comment', sellerName: null, allowedContacts: allowedContacts(profile) });
  };

  v1.patch('/social/actions/:id', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const { body } = z.object({ body: z.string().min(1).max(1500) }).parse(req.body);
      const out = await withWorkspace(req.workspaceId, async (c) => {
        const { a, acct } = await load(c, req.workspaceId, req.params.id);
        if (!a) return { code: 404 };
        if (a.status !== 'pending') return { code: 409 };
        const flags = await check(c, a, acct, body); // a person has now written it, so the "needs a real answer" warnings are cleared
        const row = (await c.query('update social_actions set body=$2, edited=($2 <> original_body), flags=$3 where id=$1 returning id', [a.id, body, JSON.stringify(flags)])).rows[0];
        return { row };
      });
      if (out.code) return res.status(out.code).json({ error: out.code === 404 ? 'not_found' : 'not_pending' });
      res.json(await one(req.workspaceId, req.params.id));
    } catch (e) { next(e); }
  });

  async function one(workspaceId, actionId) {
    const r = await withWorkspace(workspaceId, async (c) => (await c.query(`select ${SELECT} ${FROM} where a.id=$1`, [actionId])).rows[0]);
    return r && present(r);
  }

  v1.post('/social/actions/:id/approve', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const out = await withWorkspace(req.workspaceId, async (c) => {
        const { a, acct } = await load(c, req.workspaceId, req.params.id);
        if (!a) return { code: 404 };
        if (a.status !== 'pending') return { code: 409, error: 'not_pending' };
        if (acct.status === 'paused') return { code: 409, error: 'account_paused' };
        const flags = await check(c, a, acct, a.body);
        if (hasBlock(flags)) return { code: 422, error: 'blocked', flags };
        // Replies go out by themselves where the platform allows it; everything else is yours to post.
        const auto = a.kind === 'reply' && !!acct.token_enc && adapterFor(acct).canAutoPost(acct);
        await c.query('update social_actions set status=$2, flags=$3, decided_at=now() where id=$1', [a.id, auto ? 'approved' : 'manual_ready', JSON.stringify(flags)]);
        return { auto };
      });
      if (out.code) return res.status(out.code).json({ error: out.error || 'not_found', flags: out.flags });
      res.json({ ...(await one(req.workspaceId, req.params.id)), willPostAutomatically: out.auto });
    } catch (e) { next(e); }
  });

  v1.post('/social/actions/:id/reject', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const { reason } = z.object({ reason: z.string().max(300).optional() }).parse(req.body || {});
      const n = await withWorkspace(req.workspaceId, async (c) => (await c.query(
        "update social_actions set status='rejected', reject_reason=$2, decided_at=now() where id=$1 and status in ('pending','approved','manual_ready')", [req.params.id, reason || null])).rowCount);
      n ? res.json(await one(req.workspaceId, req.params.id)) : res.status(409).json({ error: 'cannot_reject' });
    } catch (e) { next(e); }
  });

  // For comments you posted yourself on someone else's post (or a reply you chose to post by hand).
  v1.post('/social/actions/:id/mark-posted', async (req, res, next) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const n = await withWorkspace(req.workspaceId, async (c) => {
        const r = await c.query("update social_actions set status='manual_done', posted_at=now() where id=$1 and status='manual_ready' returning comment_id", [req.params.id]);
        if (r.rows[0]?.comment_id) await c.query("update social_comments set status='replied' where id=$1", [r.rows[0].comment_id]);
        return r.rowCount;
      });
      n ? res.json(await one(req.workspaceId, req.params.id)) : res.status(409).json({ error: 'not_ready' });
    } catch (e) { next(e); }
  });
}
