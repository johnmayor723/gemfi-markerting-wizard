import { ImapFlow } from 'imapflow';
import { pool } from '../db.js';
import { decrypt } from './crypto.js';
import { ingestRaw } from './inbound.js';

// Real mailbox access. Reads unseen mail from the inbox and marks it seen.
// NOTE: written against the imapflow docs but not run against a live mailbox yet.
export async function fetchUnseenImap(cfg) {
  const client = new ImapFlow({ host: cfg.host, port: cfg.port || 993, secure: cfg.secure !== false, auth: { user: cfg.user, pass: cfg.pass }, logger: false });
  const out = [];
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      for await (const m of client.fetch({ seen: false }, { source: true, uid: true })) {
        out.push({ uid: m.uid, raw: m.source });
        if (out.length >= 200) break;
      }
      if (out.length) await client.messageFlagsAdd({ uid: out.map((o) => o.uid).join(',') }, ['\\Seen'], { uid: true });
    } finally { lock.release(); }
  } finally { await client.logout().catch(() => {}); }
  return out.map((o) => o.raw);
}

export async function pollMailboxes(fetchUnseen = fetchUnseenImap) {
  const { rows } = await pool.query('select * from mailbox_domains()');
  const stats = { mailboxes: rows.length, messages: 0, errors: 0 };
  for (const r of rows) {
    try {
      const raws = await fetchUnseen(JSON.parse(decrypt(r.imap_enc)));
      for (const raw of raws) { await ingestRaw({ workspaceId: r.workspace_id, raw }); stats.messages++; }
    } catch { stats.errors++; }
  }
  return stats;
}
