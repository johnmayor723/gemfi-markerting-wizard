import { simpleParser } from 'mailparser';
import crypto from 'node:crypto';
import { withWorkspace } from '../db.js';
import { classifyReply, freshText } from './classify.js';
import { globalOptOut } from './send.js';

const OUR_ID = /m_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@[^\s>"')]+/gi;
const addr = (a) => a?.value?.[0]?.address?.toLowerCase() || '';
const reportType = (p) => (p.headers.get('content-type')?.params?.['report-type'] || '').toLowerCase();

// Reads one raw email that arrived at a client's reply mailbox. It is a bounce
// notice, a spam complaint, an out-of-office, or a person answering.
export async function ingestRaw({ workspaceId, raw }) {
  const source = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  const p = await simpleParser(source);
  const rawId = (p.messageId || `sha:${crypto.createHash('sha256').update(source).digest('hex')}`).replace(/[<>]/g, '');
  const from = addr(p.from);
  const body = (p.text || '').trim();
  const rt = reportType(p);

  const ours = [...new Set([...(source.match(OUR_ID) || [])])];
  const refs = [].concat(p.inReplyTo || [], p.references || []).map((x) => x.replace(/[<>]/g, ''));
  const ids = [...new Set([...refs.filter((r) => r.startsWith('m_')), ...ours])];

  return withWorkspace(workspaceId, async (c) => {
    if ((await c.query('select 1 from replies where raw_message_id=$1', [rawId])).rowCount) return { duplicate: true };
    let msg = ids.length ? (await c.query('select id, lead_id, to_email, domain_id from messages where message_id = any($1) limit 1', [ids])).rows[0] : null;
    if (!msg && from) msg = (await c.query("select id, lead_id, to_email, domain_id from messages where to_email=$1 and status in ('sent','dry_run') order by sent_at desc nulls last limit 1", [from])).rows[0] || null;

    let category, by = 'rule', confidence = 1, optOut = null;
    const isDsn = rt === 'delivery-status' || /^(mailer-daemon|postmaster)@/i.test(from);
    if (rt === 'feedback-report') {
      category = 'complaint';
      if (msg) { await c.query("update messages set status='complained' where id=$1", [msg.id]); optOut = [msg.to_email, 'spam complaint']; }
    } else if (isDsn) {
      category = 'bounce';
      const status = (source.match(/Status:\s*(\d\.\d+\.\d+)/i) || [])[1] || '';
      const hard = status.startsWith('5') || (!status && /user unknown|no such user|does not exist|mailbox unavailable/i.test(source));
      if (msg) {
        await c.query("update messages set status='bounced', last_error=$2 where id=$1", [msg.id, `bounce ${status || 'unknown'}`.slice(0, 200)]);
        if (hard) optOut = [msg.to_email, 'hard bounce'];
      }
    } else if ((p.headers.get('auto-submitted') && p.headers.get('auto-submitted') !== 'no') || /auto_reply|auto-reply/i.test(String(p.headers.get('precedence') || '') + String(p.headers.get('x-autoreply') || ''))) {
      category = 'auto_reply';
    } else {
      const r = await classifyReply(`${p.subject || ''}\n${body}`, { workspaceId });
      ({ category, confidence } = r); by = r.by;
    }

    await c.query(
      `insert into replies(workspace_id,message_id,lead_id,from_email,subject,body_text,raw_message_id,category,category_by,confidence)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [workspaceId, msg?.id ?? null, msg?.lead_id ?? null, from, p.subject ?? null, freshText(body).slice(0, 5000) || body.slice(0, 5000), rawId, category, by, confidence]);

    // someone asking to stop is honoured everywhere; "no thanks" is honoured for this client
    if (category === 'unsubscribe' && (msg?.to_email || from)) optOut = [msg?.to_email || from, 'asked to stop by reply'];
    if (category === 'not_interested' && (msg?.to_email || from)) {
      await c.query("insert into do_not_contact(workspace_id,kind,value,reason) values ($1,'email',$2,'declined by reply') on conflict do nothing", [workspaceId, msg?.to_email || from]);
      await c.query("update leads set status='suppressed', suppressed_by='declined by reply' where id=$1 and status<>'suppressed'", [msg?.lead_id ?? null]);
    }
    return { category, by, matched: !!msg, optOut };
  }).then(async (res) => {
    if (res?.optOut) { await globalOptOut('email', res.optOut[0].toLowerCase(), res.optOut[1]); }
    return res && { category: res.category, by: res.by, matched: res.matched, duplicate: res.duplicate };
  });
}
