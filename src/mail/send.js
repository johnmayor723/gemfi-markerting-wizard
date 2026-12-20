import crypto from 'node:crypto';
import { pool, withWorkspace, withAdmin } from '../db.js';
import { config } from '../config.js';
import { decrypt, makeUnsubToken } from './crypto.js';
import { getTransport } from './transport.js';
import { dailyCap, inWindow, allowedByNow, dayStart } from './limits.js';
import { suppressedBy } from '../leads/discover.js';

export const footer = (d, url) => `\n\n--\n${d.from_name}\n${d.postal_address}\nNot relevant to you? Unsubscribe: ${url}`;
export const unsubUrl = (token) => `${config.mail.publicUrl}/u/${token}`;

// Global opt-out: add to the platform-wide list and reach every client's existing leads and queued mail.
export async function globalOptOut(kind, value, reason) {
  await withAdmin((c) => c.query('insert into do_not_contact(workspace_id,kind,value,reason) values (null,$1,$2,$3) on conflict do nothing', [kind, value, reason]));
  await pool.query('select apply_global_dnc($1,$2)', [kind, value]);
}

// Turns approved drafts into queued messages, after checking everything again.
export async function queueMessages({ workspaceId, profileId, draftIds, domainId }) {
  return withWorkspace(workspaceId, async (c) => {
    const domains = (await c.query("select * from sending_domains where status='verified' and ($1::uuid is null or id=$1)", [domainId ?? null])).rows;
    const dnc = (await c.query('select kind, value from do_not_contact')).rows;
    const drafts = (await c.query(
      `select d.id, d.subject, d.body, d.lead_id, d.channel, l.emails, l.phones, l.domain, l.status as lead_status
       from drafts d join leads l on l.id = d.lead_id
       where d.profile_id=$1 and d.status='approved' and d.channel='email' and ($2::uuid[] is null or d.id = any($2))
         and not exists (select 1 from messages m where m.draft_id = d.id) order by l.score desc nulls last`, [profileId, draftIds ?? null])).rows;
    const results = [];
    if (!domains.length) return { error: 'no_verified_domain', results };
    if (domains.length > 1 && !domainId) return { error: 'choose_domain', results };
    const dom = domains[0];
    for (const d of drafts) {
      const skip = (reason) => results.push({ draftId: d.id, status: 'skipped', reason });
      const to = d.emails[0]?.value?.toLowerCase();
      if (!to) { skip('lead has no email'); continue; }
      if (d.lead_status === 'suppressed' || d.lead_status === 'rejected') { skip(`lead is ${d.lead_status}`); continue; }
      const sup = suppressedBy({ domain: d.domain, emails: d.emails, phones: d.phones }, dnc);
      if (sup) { skip(`do-not-contact: ${sup}`); continue; }
      const recent = (await c.query("select 1 from messages where to_email=$1 and status in ('queued','sent','dry_run') and created_at > now() - interval '30 days'", [to])).rowCount;
      if (recent) { skip('this address was contacted in the last 30 days'); continue; }
      const id = crypto.randomUUID();
      const token = makeUnsubToken(`${workspaceId}.${id}`);
      await c.query(
        `insert into messages(id,workspace_id,draft_id,lead_id,domain_id,to_email,subject,body_text,message_id,unsub_token)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, workspaceId, d.id, d.lead_id, dom.id, to, d.subject, d.body + footer(dom, unsubUrl(token)), `m_${id}@${dom.domain}`, token]);
      results.push({ draftId: d.id, messageId: id, status: 'queued', to });
    }
    return { results, queued: results.filter((r) => r.status === 'queued').length };
  });
}

// Pauses a domain whose results look bad, before it damages its reputation.
export function healthVerdict({ sample, bounces, complaints }) {
  if (complaints >= 1) return `spam complaint received (${complaints})`;
  if (sample >= 50 && bounces / sample > 0.02) return `bounce rate ${(100 * bounces / sample).toFixed(1)}% is over 2%`;
  if (sample < 50 && bounces >= 3) return `${bounces} bounces in the first ${sample} emails`;
  return null;
}

async function health(c, domainId) {
  const r = (await c.query(
    `select count(*)::int sample, count(*) filter (where status='bounced')::int bounces, count(*) filter (where status='complained')::int complaints
     from (select status from messages where domain_id=$1 and status in ('sent','dry_run','bounced','complained') order by coalesce(sent_at, created_at) desc limit 200) x`, [domainId])).rows[0];
  return r;
}

const HARD = new Set([550, 551, 553, 554]);

async function sendOne(wsId, domainId, now, transport) {
  return withWorkspace(wsId, async (c) => {
    const dom = (await c.query("select * from sending_domains where id=$1 and status='verified' for update", [domainId])).rows[0];
    if (!dom) return 'inactive';
    const h = await health(c, dom.id);
    const bad = healthVerdict(h);
    if (bad) { await c.query("update sending_domains set status='paused', paused_reason=$2 where id=$1", [dom.id, bad]); return 'paused'; }
    if (!inWindow(now, dom.timezone, config.mail.windowStart, config.mail.windowEnd)) return 'outside_window';
    const cap = dailyCap(dom, now);
    const sentToday = (await c.query("select count(*)::int n from messages where domain_id=$1 and status in ('sent','dry_run') and sent_at >= $2", [dom.id, dayStart(now, dom.timezone)])).rows[0].n;
    if (sentToday >= Math.min(cap, allowedByNow(cap, now, dom.timezone, config.mail.windowStart, config.mail.windowEnd))) return sentToday >= cap ? 'cap_reached' : 'spreading';

    const m = (await c.query("select * from messages where domain_id=$1 and status='queued' and next_attempt_at <= $2 order by created_at limit 1 for update skip locked", [dom.id, now])).rows[0];
    if (!m) return 'empty';
    // last look at the do-not-contact list and the lead, right before sending
    const lead = (await c.query('select domain, emails, phones, status from leads where id=$1', [m.lead_id])).rows[0];
    const dnc = (await c.query('select kind, value from do_not_contact')).rows;
    const why = lead.status === 'suppressed' ? 'lead suppressed' : suppressedBy(lead, dnc);
    if (why) { await c.query("update messages set status='blocked', last_error=$2 where id=$1", [m.id, String(why)]); return 'blocked'; }

    if (!transport) {
      await c.query("update messages set status='dry_run', sent_at=$2, attempts=attempts+1 where id=$1", [m.id, now]);
      return 'dry_run';
    }
    try {
      await transport.sendMail({
        from: `"${dom.from_name.replace(/"/g, '')}" <${dom.from_email}>`, to: m.to_email, subject: m.subject, text: m.body_text,
        messageId: `<${m.message_id}>`,
        headers: { 'List-Unsubscribe': `<${unsubUrl(m.unsub_token)}>, <mailto:${dom.from_email}?subject=unsubscribe>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
        dkim: { domainName: dom.domain, keySelector: dom.dkim_selector, privateKey: decrypt(dom.dkim_private_enc) },
      });
      await c.query("update messages set status='sent', sent_at=$2, attempts=attempts+1, last_error=null where id=$1", [m.id, now]);
      return 'sent';
    } catch (err) {
      const code = err.responseCode || 0;
      if (HARD.has(code)) {
        await c.query("update messages set status='bounced', attempts=attempts+1, last_error=$2 where id=$1", [m.id, `${code} ${String(err.response || err.message).slice(0, 200)}`]);
        return { hardBounce: m.to_email };
      }
      const attempts = m.attempts + 1;
      await c.query('update messages set status=$2, attempts=$3, last_error=$4, next_attempt_at=$5 where id=$1',
        [m.id, attempts >= 3 ? 'failed' : 'queued', attempts, String(err.message).slice(0, 300), new Date(now.getTime() + 5 * 60_000 * 2 ** attempts)]);
      return 'retry';
    }
  });
}

// One pass over every domain with work. Sends at most one message per domain, so
// running it every minute spreads the day's volume instead of sending in a burst.
export async function sendTick({ now = new Date(), transport = getTransport() } = {}) {
  const { rows } = await pool.query('select * from sendable_domains($1)', [now]);
  const out = {};
  for (const r of rows) {
    const res = await sendOne(r.workspace_id, r.domain_id, now, transport);
    if (res?.hardBounce) { await globalOptOut('email', res.hardBounce, 'hard bounce'); out.bounced = (out.bounced || 0) + 1; }
    else out[res] = (out[res] || 0) + 1;
  }
  return out;
}
