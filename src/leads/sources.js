import { config } from '../config.js';
import { getHtml, assertSafeUrl } from '../crawl/fetch.js';
import { parsePage } from '../crawl/extract.js';
import { domainOf } from './dedupe.js';

const BIG = /(^|\.)(facebook|instagram|twitter|x|linkedin|youtube|tiktok|google|wa|whatsapp|apple|wikipedia|pinterest|bing|yahoo|t)\.(com|me|org|co|net)$|(^|\.)(goo\.gl|bit\.ly)$/i;

// Each source returns candidates: { name?, url, source, sourceUrl }.

export const fromUrls = (urls) => urls.map((url) => ({ url, source: 'provided', sourceUrl: null }));

// A directory or listing page: take links that lead to other sites.
export async function fromDirectory(dirUrl) {
  await assertSafeUrl(dirUrl);
  const got = await getHtml(dirUrl);
  if (!got) return [];
  const page = parsePage(got.html, got.url);
  const here = new URL(got.url).hostname;
  const out = new Map();
  for (const l of page.links) {
    let u; try { u = new URL(l.href); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || u.hostname === here || BIG.test(u.hostname)) continue;
    const d = domainOf(u.href);
    if (!out.has(d)) out.set(d, { url: u.origin + '/', name: l.text || undefined, source: 'directory', sourceUrl: got.url });
  }
  return [...out.values()];
}

// Web search through the Brave Search API (official, needs BRAVE_API_KEY).
export async function fromSearch(query, count = 20) {
  if (!config.braveKey) return null; // not configured
  const r = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(count, 20)}`, {
    headers: { accept: 'application/json', 'x-subscription-token': config.braveKey },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`search ${r.status}`);
  const j = await r.json();
  return (j.web?.results || [])
    .filter((x) => { try { return !BIG.test(new URL(x.url).hostname); } catch { return false; } })
    .map((x) => ({ name: x.title, url: new URL(x.url).origin + '/', source: 'search', sourceUrl: `search:${query}` }));
}
