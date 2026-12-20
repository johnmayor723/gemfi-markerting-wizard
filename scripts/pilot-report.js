#!/usr/bin/env node
// Pilot scorecard: pulls the numbers from a running API and checks each phase gate.
//   AGENT_API_URL=https://agent.example.com AGENT_API_KEY=ma_... node scripts/pilot-report.js
// Exit code 0 only when every gate has enough data and passes.
import { fileURLToPath } from 'node:url';
import { createClient } from '../packages/client/index.js';

export const GATES = {
  profiles: { minRated: 5, minAverage: 4 },
  leads: { minRated: 20, minRate: 0.7 },
  drafts: { minDecided: 20, minRate: 0.5 },
  sending: { minSent: 200, maxBounce: 0.02, maxComplaint: 0.001 },
};

const pct = (n) => (n == null ? 'n/a' : (n * 100).toFixed(1) + '%');
// Each gate: { name, status: pass | fail | waiting, detail }. "waiting" means not enough real data yet.
export function buildReport(d) {
  const out = [];
  const rated = d.profiles.filter((p) => p.rating);
  const avg = rated.length ? rated.reduce((s, p) => s + p.rating, 0) / rated.length : null;
  out.push({ name: 'Business profiles rated by their owners', status: rated.length < GATES.profiles.minRated ? 'waiting' : avg >= GATES.profiles.minAverage ? 'pass' : 'fail',
    detail: `${rated.length} rated, average ${avg == null ? 'n/a' : avg.toFixed(1)} of 5 (need ${GATES.profiles.minRated}+ rated, average ${GATES.profiles.minAverage}+)` });

  const lr = d.leads.reduce((a, s) => ({ approved: a.approved + (s.approved || 0), rated: a.rated + (s.ratedCount || 0) }), { approved: 0, rated: 0 });
  const rate = lr.rated ? lr.approved / lr.rated : null;
  out.push({ name: 'Leads the client calls a good fit', status: lr.rated < GATES.leads.minRated ? 'waiting' : rate >= GATES.leads.minRate ? 'pass' : 'fail',
    detail: `${pct(rate)} of ${lr.rated} rated (need ${GATES.leads.minRated}+ rated, ${pct(GATES.leads.minRate)}+)` });

  const dr = d.drafts.reduce((a, s) => ({ ok: a.ok + (s.approved_unedited || 0), decided: a.decided + (s.decided || 0) }), { ok: 0, decided: 0 });
  const drate = dr.decided ? dr.ok / dr.decided : null;
  out.push({ name: 'Emails approved without edits', status: dr.decided < GATES.drafts.minDecided ? 'waiting' : drate >= GATES.drafts.minRate ? 'pass' : 'fail',
    detail: `${pct(drate)} of ${dr.decided} decided (need ${GATES.drafts.minDecided}+ decided, ${pct(GATES.drafts.minRate)}+)` });

  const real = d.send.reduce((a, s) => ({ sent: a.sent + (s.counts.sent || 0), bounced: a.bounced + (s.counts.bounced || 0), complained: a.complained + (s.counts.complained || 0), dry: a.dry + (s.counts.dry_run || 0) }), { sent: 0, bounced: 0, complained: 0, dry: 0 });
  const denom = real.sent + real.bounced + real.complained;
  const bounce = denom ? real.bounced / denom : null, complaint = denom ? real.complained / denom : null;
  const enough = real.sent >= GATES.sending.minSent;
  out.push({ name: 'Real emails sent, bounces and spam complaints', status: !enough ? 'waiting' : bounce < GATES.sending.maxBounce && complaint < GATES.sending.maxComplaint ? 'pass' : 'fail',
    detail: `${real.sent} sent${real.dry ? ` (+${real.dry} dry-run, not counted)` : ''}, bounces ${pct(bounce)}, complaints ${pct(complaint)} (need ${GATES.sending.minSent}+ sent, bounces under ${pct(GATES.sending.maxBounce)}, complaints under ${pct(GATES.sending.maxComplaint)})` });

  const by = {}; for (const r of d.replies) by[r.category] = (by[r.category] || 0) + 1;
  const info = [
    `Replies: ${d.replies.length} (${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`,
    `Social: ${d.social.posted} posted, ${d.social.waiting_for_you} waiting for you, ${d.social.pending} to approve, ${d.social.failed} failed, approved unedited ${pct(d.social.approvedUneditedRate)}`,
    `Chat: ${d.chat.visitor_messages || 0} questions, ${d.chat.answered || 0} answered, ${d.chat.unanswered || 0} unanswered, ${d.chat.leads || 0} leads left`,
    `Model spend: $${d.usage.usage.reduce((s, r) => s + (r.cost_usd || 0), 0).toFixed(2)}`,
  ];
  return { gates: out, info, ok: out.every((g) => g.status === 'pass') };
}

export function format(r) {
  const mark = { pass: 'PASS   ', fail: 'FAIL   ', waiting: 'WAITING' };
  return [...r.gates.map((g) => `${mark[g.status]} ${g.name}\n        ${g.detail}`), '', ...r.info, '', r.ok ? 'All gates pass.' : 'Not ready: ' + r.gates.filter((g) => g.status !== 'pass').map((g) => `${g.name} (${g.status})`).join('; ')].join('\n');
}

export async function collect(agent) {
  const { profiles } = await agent.profiles.list();
  const ready = profiles.filter((p) => p.status === 'ready');
  return {
    profiles: ready,
    leads: await Promise.all(ready.map((p) => agent.leads.stats(p.id))),
    drafts: await Promise.all(ready.map((p) => agent.drafts.stats(p.id))),
    send: (await agent.sending.stats()).domains,
    replies: (await agent.sending.replies({ limit: 200 })).replies,
    social: await agent.social.stats(), chat: await agent.chat.stats(), usage: await agent.usage(),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { AGENT_API_URL: baseUrl, AGENT_API_KEY: apiKey } = process.env;
  if (!baseUrl || !apiKey) { console.error('Set AGENT_API_URL and AGENT_API_KEY'); process.exit(2); }
  const r = buildReport(await collect(createClient({ apiKey, baseUrl })));
  console.log(format(r));
  process.exit(r.ok ? 0 : 1);
}
