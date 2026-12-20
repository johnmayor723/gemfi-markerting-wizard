import { withWorkspace } from '../db.js';
import { suppressedBy } from '../leads/discover.js';
import { writeDraft } from './write.js';
import { validateDraft } from './validate.js';

export async function generateDrafts({ workspaceId, jobId, profileId, leadIds, channel = 'email', tone = 'friendly', instruction, replaces }) {
  const { prof, leads, pending, dnc } = await withWorkspace(workspaceId, async (c) => ({
    prof: (await c.query("select profile from business_profiles where id=$1 and status='ready'", [profileId])).rows[0],
    leads: (await c.query(
      `select id,name,domain,url,emails,phones,description,excerpt,status from leads where profile_id=$1 and id = any($2::uuid[])`, [profileId, leadIds])).rows,
    pending: (await c.query("select lead_id from drafts where profile_id=$1 and channel=$2 and status='pending'", [profileId, channel])).rows,
    dnc: (await c.query('select kind, value from do_not_contact')).rows,
  }));
  if (!prof) throw new Error('profile is not ready');
  const havePending = new Set(pending.map((r) => r.lead_id));
  const results = [];

  const jobs = leads.map((lead) => async () => {
    const skip = (reason) => results.push({ leadId: lead.id, name: lead.name, status: 'skipped', reason });
    if (lead.status === 'suppressed') return skip('lead is on a do-not-contact list');
    if (lead.status === 'rejected') return skip('client rejected this lead');
    const sup = suppressedBy({ ...lead, emails: lead.emails, phones: lead.phones }, dnc);
    if (sup) return skip(`do-not-contact match: ${sup}`);
    if (channel === 'email' && !lead.emails.length) return skip('no email address found for this lead');
    if (havePending.has(lead.id) && !replaces) return skip('already has a draft waiting for approval');

    const d = await writeDraft({ channel, tone, instruction, profile: prof.profile, lead, workspaceId, jobId });
    const flags = validateDraft(d, d.ctx);
    const id = await withWorkspace(workspaceId, async (c) => {
      if (replaces) await c.query("update drafts set status='superseded' where id=$1 and status='pending'", [replaces]);
      return (await c.query(
        `insert into drafts(workspace_id,profile_id,lead_id,channel,subject,body,original_subject,original_body,facts,claims,flags,ctx,generator)
         values ($1,$2,$3,$4,$5,$6,$5,$6,$7,$8,$9,$10,$11) returning id`,
        [workspaceId, profileId, lead.id, channel, d.subject, d.body, JSON.stringify(d.facts), JSON.stringify(d.claims),
          JSON.stringify(flags), JSON.stringify(d.ctx), d.generator])).rows[0].id;
    });
    results.push({ leadId: lead.id, name: lead.name, status: 'created', draftId: id, generator: d.generator, blocked: flags.some((f) => f.level === 'block') });
  });
  for (let i = 0; i < jobs.length; i += 2) await Promise.all(jobs.slice(i, i + 2).map((j) => j()));
  const known = new Set(leads.map((l) => l.id));
  for (const id of leadIds) if (!known.has(id)) results.push({ leadId: id, status: 'skipped', reason: 'lead not found' });
  return { created: results.filter((r) => r.status === 'created').length, skipped: results.filter((r) => r.status === 'skipped').length, results };
}
