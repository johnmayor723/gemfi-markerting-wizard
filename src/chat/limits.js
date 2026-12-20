// Small in-memory limiter: n requests per window for a key. Enough to blunt a script hammering one
// site; the per-site daily cap in the database is the hard ceiling on cost.
const hits = new Map();
export function allow(key, n, windowMs, now = Date.now()) {
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= n) { hits.set(key, arr); return false; }
  arr.push(now); hits.set(key, arr);
  if (hits.size > 20_000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
  return true;
}
export const resetLimits = () => hits.clear();

// example.com allows example.com, www.example.com and any subdomain; nothing else.
export function originAllowed(site, origin) {
  if (!origin) return site.allow_no_origin;
  let host; try { host = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  return site.allowed_domains.some((d) => host === d || host.endsWith('.' + d));
}
