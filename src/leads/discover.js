import { withWorkspace } from '../db.js';
import { config } from '../config.js';
import { crawlSite } from '../crawl/site.js';
import { extractFields } from '../crawl/extract.js';
import { assertSafeUrl } from '../crawl/fetch.js';
import { fromUrls, fromDirectory, fromSearch } from './sources.js';
import { makeDedupe, domainOf } from './dedupe.js';
import { scoreLeads } from './score.js';

const last10 = (s) => String(s).replace(/\D/g, '').slice(-10);
export const normDnc = (kind, value) =>
  kind === 'email' ? String(value).trim().toLowerCase()
  : kind === 'domain' ? String(value).trim().toLowerCase().replace(/^www\./, '')
  : last10(value);

export function suppressedBy(lead, dnc) {
  const has = (kind, v) => dnc.some((d) => d.kind === kind && d.value === v);
  for (const e of lead.emails) {
    const v = e.value.toLowerCase();
    if (has('email', v)) return `email ${v}`;
    if (has('domain', v.split('@')[1])) return `domain ${v.split('@')[1]}`;
  }
  if (has('domain', lead.domain)) return `domain ${lead.domain}`;
  for (const p of lead.phones) if (last10(p.value).length === 10 && has('phone', last10(p.value))) return 'phone';
  return null;
}

async function pmap(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

export async function discoverLeads({ workspaceId, jobId, profileId, icp, sources = {}, maxLeads = 100 }) {
  const { prof, existing, dnc } = await withWorkspace(workspaceId, async (c) => ({
    prof: (await c.query("select profile, status from business_profiles where id=$1", [profileId])).rows[0],
    existing: (await c.query('select name, domain, emails, phones from leads where profile_id=$1', [profileId])).rows,
    dnc: (await c.query('select kind, value from do_not_contact')).rows,
  }));
  if (!prof || prof.status !== 'ready') throw new Error('profile is not ready');
  const p = prof.profile;
  const seller = `${p.summary} ${(p.offerings || []).join('; ')}`.trim();
  const target = icp || p.audience || (p.offerings || []).join(', ') || p.summary;
  const geo = (p.address?.value || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.length >= 3 && !/\d/.test(s));
  const own = domainOf(p.url);

  const warnings = [];
  let cands = [...fromUrls(sources.urls || [])];
  for (const d of sources.directories || []) {
    try { cands.push(...await fromDirectory(d)); } catch (e) { warnings.push(`directory ${d}: ${e.message}`); }
  }
  for (const q of sources.searchQueries || []) {
    try {
      const r = await fromSearch(q);
      if (r === null) { warnings.push('search source not configured (set BRAVE_API_KEY)'); break; }
      cands.push(...r);
    } catch (e) { warnings.push(`search "${q}": ${e.message}`); }
  }

  const stats = { candidates: cands.length, created: 0, duplicates: [], suppressed: 0, unreachable: 0, warnings };
  const dedupe = makeDedupe(existing);
  const seen = new Set([own]);
  const todo = [];
  for (const c of cands) {
    let d;
    try { await assertSafeUrl(c.url); d = domainOf(c.url); } catch { stats.unreachable++; continue; }
    if (seen.has(d)) { if (d !== own) stats.duplicates.push({ url: c.url, reason: 'same domain' }); continue; }
    seen.add(d);
    todo.push({ ...c, domain: d });
  }

  const enriched = (await pmap(todo.slice(0, maxLeads * 2), 3, async (c) => {
    try {
      const site = await crawlSite(c.url, { maxPages: 3 });
      if (!site.pages.length) { stats.unreachable++; return null; }
      const f = extractFields(site.pages, site.origin);
      return {
        name: f.name.value || c.name || c.domain, domain: c.domain, url: site.origin + '/',
        emails: f.emails, phones: f.phones, socials: f.socials, description: f.description?.value || null,
        address: f.address?.value || '', source: c.source, sourceUrl: c.sourceUrl,
        text: site.pages.map((x) => x.text).join(' ').slice(0, 4000),
      };
    } catch { stats.unreachable++; return null; }
  })).filter(Boolean);

  const fresh = [];
  for (const l of enriched) {
    if (fresh.length >= maxLeads) break;
    const why = dedupe.check(l);
    if (why) { stats.duplicates.push({ url: l.url, reason: why }); continue; }
    dedupe.add(l);
    const sup = suppressedBy(l, dnc);
    if (sup) { l.status = 'suppressed'; l.suppressedBy = sup; stats.suppressed++; }
    fresh.push(l);
  }

  const toScore = fresh.filter((l) => !l.status);
  const scores = toScore.length ? await scoreLeads({ leads: toScore, icp: target, seller, geo, workspaceId, jobId }) : [];
  toScore.forEach((l, i) => Object.assign(l, { score: scores[i].score, scoreDetail: scores[i].detail, embedding: scores[i].embedding }));

  await withWorkspace(workspaceId, async (c) => {
    for (const l of fresh) {
      const r = await c.query(
        `insert into leads(workspace_id,profile_id,name,domain,url,emails,phones,socials,description,source,source_url,status,suppressed_by,score,score_detail,embedding,excerpt)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) on conflict (profile_id,domain) do nothing`,
        [workspaceId, profileId, l.name, l.domain, l.url, JSON.stringify(l.emails), JSON.stringify(l.phones), JSON.stringify(l.socials),
          l.description, l.source, l.sourceUrl, l.status || 'new', l.suppressedBy || null, l.score ?? null,
          l.scoreDetail ? JSON.stringify(l.scoreDetail) : null, l.embedding || null, l.text.slice(0, 1500)]);
      stats.created += r.rowCount;
    }
  });
  return stats;
}
