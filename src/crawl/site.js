import { config } from '../config.js';
import { getHtml, loadRobots, sleep, assertSafeUrl } from './fetch.js';
import { parsePage, linkScore } from './extract.js';

const strip = (u) => { const x = new URL(u); x.hash = ''; return x.href.replace(/\/$/, ''); };

// Breadth-first crawl of one site: same origin only, robots.txt respected,
// pages likely to describe the business (about, services, pricing) go first.
export async function crawlSite(startUrl, { maxPages = config.crawl.maxPages } = {}) {
  const start = await assertSafeUrl(startUrl);
  const robots = await loadRobots(start.origin);
  const queue = [strip(start.href)];
  const seen = new Set(queue);
  const pages = [];
  const skipped = [];

  while (queue.length && pages.length < maxPages) {
    queue.sort((a, b) => linkScore(a) - linkScore(b));
    const url = queue.shift();
    if (robots.isAllowed(url, config.crawl.userAgent) === false) { skipped.push({ url, reason: 'robots.txt' }); continue; }
    const got = await getHtml(url);
    if (!got) { skipped.push({ url, reason: 'unreadable' }); continue; }
    const page = parsePage(got.html, got.url);
    if (page.text.length < 40 && !page.metaDescription) continue;
    pages.push(page);
    for (const l of page.links) {
      let u; try { u = new URL(l.href); } catch { continue; }
      if (u.origin !== start.origin || !/^https?:$/.test(u.protocol)) continue;
      if (/\.(pdf|jpe?g|png|gif|webp|zip|mp4|css|js|xml)$/i.test(u.pathname)) continue;
      const k = strip(u.href);
      if (!seen.has(k)) { seen.add(k); queue.push(k); }
    }
    await sleep(config.crawl.delayMs);
  }
  return { origin: start.origin, pages, skipped };
}

// Public social profiles: read only the page's own title and description tags,
// and only where robots.txt allows. Many networks block bots; failures are normal.
export async function readSocialProfile(url) {
  try {
    const u = await assertSafeUrl(url);
    const robots = await loadRobots(u.origin);
    if (robots.isAllowed(url, config.crawl.userAgent) === false) return { url, ok: false, reason: 'robots.txt' };
    const got = await getHtml(url);
    if (!got) return { url, ok: false, reason: 'unreadable' };
    const p = parsePage(got.html, got.url);
    if (!p.title && !p.metaDescription) return { url, ok: false, reason: 'no public details' };
    return { url, ok: true, title: p.title, description: p.metaDescription };
  } catch (e) {
    return { url, ok: false, reason: e.message };
  }
}
