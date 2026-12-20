import { pool, withWorkspace } from '../db.js';
import { config } from '../config.js';
import { decrypt } from '../mail/crypto.js';
import { adapterFor } from './adapters.js';
import { classifyComment } from './classify.js';
import { writeSocial } from './write.js';
import { validateDraft, hasBlock } from '../drafts/validate.js';

const DAY = 86_400_000;
const WATCH_DAILY_MAX = 3;       // comments on other people's posts stay few, whatever the cap
const STALE_COMMENT_DAYS = 7;
const NEW_POST_DAYS = 3;
const MIN_GAP_MS = 5 * 60_000;   // between two posts from one account

export async function loadProfile(c, account) {
  const q = account.profile_id
    ? await c.query("select id, profile from business_profiles where id=$1 and status='ready'", [account.profile_id])
    : await c.query("select id, profile from business_profiles where status='ready' order by created_at desc limit 1");
  return q.rows[0]?.profile || null;
}
export const allowedContacts = (p) => [...(p.emails || []).map((e) => e.value), ...(p.phones || []).map((x) => x.value), p.url].filter(Boolean);

const authFailure = (e) => [401, 403].includes(e.status) || /\b(token|oauth|permission|expired)\b/i.test(e.message);

// One account, one pass: read new posts and comments, then draft what needs a person's approval.
export async function pollAccount({ workspaceId, accountId, now = new Date(), jobId = null }) {
  const ctx = await withWorkspace(workspaceId, async (c) => {
    const a = (await c.query('select * from social_accounts where id=$1', [accountId])).rows[0];
    if (!a) return null;
    const own = a.role === 'watch' && a.platform === 'instagram'
      ? (await c.query("select platform_user_id, token_enc from social_accounts where platform='instagram' and role='own' and token_enc is not null and status='active' limit 1")).rows[0] : null;
    return { a, profile: await loadProfile(c, a), own };
  });
  if (!ctx) return { error: 'account not found' };
  const { a, profile } = ctx;
  const adapter = adapterFor(a);
  const result = { account: a.handle, newPosts: 0, newComments: 0, drafted: 0, skipped: 0 };
  const stamp = (err, hours = 0) => withWorkspace(workspaceId, (c) =>
    c.query('update social_accounts set last_polled_at=$2, last_error=$3, status=case when $4 then $5 else status end where id=$1',
      [a.id, new Date(now.getTime() - hours * 3_600_000), err ? String(err.message).slice(0, 300) : null, !!(err && authFailure(err)), a.role === 'own' ? 'needs_connection' : 'error']));
  try {
    if (!profile) throw Object.assign(new Error('no ready business profile to write from'), { soft: true });
    const token = a.token_enc ? decrypt(a.token_enc) : null;
    const ownToken = ctx.own ? { userId: ctx.own.platform_user_id, token: decrypt(ctx.own.token_enc) } : null;
    const seen = await adapter.readPosts(a, { token, ownToken });

    const fresh = await withWorkspace(workspaceId, async (c) => {
      const out = [];
      for (const p of seen) {
        const r = await c.query(
          `insert into social_posts(workspace_id,account_id,external_id,url,author,text,posted_at) values ($1,$2,$3,$4,$5,$6,$7)
           on conflict (account_id, external_id) do nothing returning id, external_id, url, author, text, posted_at`,
          [workspaceId, a.id, p.externalId, p.url, p.author, p.text || '', p.postedAt]);
        if (r.rows[0]) out.push(r.rows[0]);
      }
      return out;
    });
    result.newPosts = fresh.length;

    const budget = await withWorkspace(workspaceId, async (c) => {
      const used = (await c.query("select count(*)::int n from social_actions where account_id=$1 and created_at > $2", [a.id, new Date(now - DAY)])).rows[0].n;
      return Math.max(0, Math.min(a.daily_draft_cap, a.role === 'watch' ? WATCH_DAILY_MAX : a.daily_draft_cap) - used);
    });
    let left = budget;
    const make = async (row) => {
      const w = await writeSocial({ ...row, profile, workspaceId, jobId });
      const flags = [...validateDraft(w, w.ctx), ...w.extra];
      await withWorkspace(workspaceId, async (c) => {
        await c.query(
          `insert into social_actions(workspace_id,account_id,kind,post_id,comment_id,body,original_body,facts,claims,flags,generator)
           values ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10) on conflict do nothing`,
          [workspaceId, a.id, row.kind, row.postId, row.commentId || null, w.body, JSON.stringify(w.facts), JSON.stringify(w.claims), JSON.stringify(flags), w.generator]);
        if (row.commentId) await c.query("update social_comments set status='drafted' where id=$1", [row.commentId]);
      });
      left--; result.drafted++;
    };

    if (a.role === 'own') {
      // Answer comments on recent posts of our own.
      const recent = await withWorkspace(workspaceId, async (c) =>
        (await c.query('select id, external_id, url, author, text from social_posts where account_id=$1 order by coalesce(posted_at, fetched_at) desc limit 5', [a.id])).rows);
      const todo = [];
      for (const post of recent) {
        const list = await adapter.readComments(a, post, { token });
        for (const cm of list) {
          if (!cm.text?.trim()) continue;
          if (cm.postedAt && now - new Date(cm.postedAt) > STALE_COMMENT_DAYS * DAY) continue;
          const row = await withWorkspace(workspaceId, async (c) =>
            (await c.query(`insert into social_comments(workspace_id,account_id,post_id,external_id,author,text,posted_at) values ($1,$2,$3,$4,$5,$6,$7)
              on conflict (account_id, external_id) do nothing returning id`, [workspaceId, a.id, post.id, cm.externalId, cm.author, cm.text, cm.postedAt])).rows[0]);
          if (!row) continue;
          result.newComments++;
          const cls = await classifyComment(cm.text, { workspaceId, jobId });
          const skip = ['spam', 'abuse'].includes(cls.category);
          await withWorkspace(workspaceId, (c) => c.query('update social_comments set category=$2, status=$3, skip_reason=$4 where id=$1',
            [row.id, cls.category, skip ? 'skipped' : 'new', skip ? `${cls.category}: not answered` : null]));
          if (skip) { result.skipped++; continue; }
          todo.push({ kind: 'reply', category: cls.category, postId: post.id, commentId: row.id, author: cm.author, text: cm.text });
        }
      }
      const order = { complaint: 0, question: 1, other: 2, praise: 3 };   // what needs an answer first
      todo.sort((x, y) => order[x.category] - order[y.category]);
      for (const row of todo) { if (left <= 0) break; await make(row); }
    } else {
      // Another account's recent posts: propose one comment each, posted by hand.
      const newest = fresh.filter((p) => !p.posted_at || now - new Date(p.posted_at) < NEW_POST_DAYS * DAY)
        .filter((p) => p.text.trim().length >= 20)
        .sort((x, y) => new Date(y.posted_at || 0) - new Date(x.posted_at || 0));
      const suppressed = a.lead_id && (await withWorkspace(workspaceId, async (c) => (await c.query("select status from leads where id=$1", [a.lead_id])).rows[0]?.status === 'suppressed'));
      if (!suppressed) for (const p of newest) { if (left <= 0) break; await make({ kind: 'comment', postId: p.id, postAuthor: p.author, text: p.text }); }
    }
    await stamp(null);
  } catch (e) {
    await stamp(e, e.soft ? 0 : 16);          // soft: try again at the next daily pass; else in about 4 hours
    result.error = e.message;
  }
  return result;
}

// Local hour in the account's timezone.
const localHour = (now, tz) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now));

// Posts approved replies, a few at a time, inside waking hours, never faster than a person would.
export async function postTick({ now = new Date() } = {}) {
  const { rows } = await pool.query('select * from social_postable($1)', [now]);
  const out = { posted: 0, failed: 0, waiting: 0 };
  for (const r of rows) {
    const res = await postOne(r.workspace_id, r.account_id, now);
    out[res] = (out[res] || 0) + 1;
  }
  return out;
}

async function postOne(workspaceId, accountId, now) {
  const job = await withWorkspace(workspaceId, async (c) => {
    const a = (await c.query('select * from social_accounts where id=$1', [accountId])).rows[0];
    const h = localHour(now, a.timezone);
    if (h < config.social.postWindowStart || h >= config.social.postWindowEnd) return { wait: true };
    const recent = (await c.query("select count(*)::int n, max(posted_at) last from social_actions where account_id=$1 and status='posted' and posted_at > $2", [accountId, new Date(now - DAY)])).rows[0];
    if (recent.n >= a.daily_post_cap) return { wait: true };
    if (recent.last && now - new Date(recent.last) < MIN_GAP_MS) return { wait: true };
    // claim one action so two workers never post the same reply
    const act = (await c.query(`update social_actions set attempts = attempts + 1 where id = (
        select id from social_actions where account_id=$1 and status='approved' and attempts < 3 order by decided_at limit 1 for update skip locked) returning *`, [accountId])).rows[0];
    if (!act) return { wait: true };
    const comment = act.comment_id ? (await c.query('select * from social_comments where id=$1', [act.comment_id])).rows[0] : null;
    const post = (await c.query('select * from social_posts where id=$1', [act.post_id])).rows[0];
    return { a, act, comment, post };
  });
  if (job.wait) return 'waiting';
  const { a, act, comment, post } = job;
  const adapter = adapterFor(a);
  try {
    if (!adapter.canAutoPost(a) || !a.token_enc || !comment) throw Object.assign(new Error('this account cannot post automatically'), { manual: true });
    const sent = await adapter.postReply(a, comment, post, act.body, { token: decrypt(a.token_enc) });
    await withWorkspace(workspaceId, async (c) => {
      await c.query("update social_actions set status='posted', posted_at=$2, posted_external_id=$3, error=null where id=$1", [act.id, now, sent.externalId || null]);
      await c.query("update social_comments set status='replied' where id=$1", [comment.id]);
    });
    return 'posted';
  } catch (e) {
    await withWorkspace(workspaceId, (c) => c.query('update social_actions set status=$2, error=$3 where id=$1',
      [act.id, e.manual ? 'manual_ready' : act.attempts >= 3 ? 'failed' : 'approved', String(e.message).slice(0, 300)]));
    return e.manual ? 'waiting' : 'failed';
  }
}

// What the scheduler runs each hour: poll accounts that are due, then post what is approved.
export async function socialTick({ now = new Date() } = {}) {
  const { rows } = await pool.query('select * from social_due_accounts($1)', [now]);
  const polled = [];
  for (const r of rows) polled.push(await pollAccount({ workspaceId: r.workspace_id, accountId: r.account_id, now }));
  return { polled, posts: await postTick({ now }) };
}
export { hasBlock };
