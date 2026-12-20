// Duplicate detection: same domain, same email or phone, or a near-identical name.
const SUFFIX = /\b(ltd|limited|llc|inc|plc|co|company|nigeria|ng|enterprises|enterprise|services|group|and|the)\b/g;
export const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(SUFFIX, ' ').replace(/\s+/g, ' ').trim();

export function jaroWinkler(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array(a.length).fill(false), bm = new Array(b.length).fill(false);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j++) {
      if (!bm[j] && a[i] === b[j]) { am[i] = bm[j] = true; m++; break; }
    }
  }
  if (!m) return 0;
  let t = 0, k = 0;
  for (let i = 0; i < a.length; i++) if (am[i]) { while (!bm[k]) k++; if (a[i] !== b[k]) t++; k++; }
  const jaro = (m / a.length + m / b.length + (m - t / 2) / m) / 3;
  let l = 0;
  while (l < 4 && a[l] === b[l]) l++;
  return jaro + l * 0.1 * (1 - jaro);
}

export const domainOf = (url) => new URL(url).hostname.toLowerCase().replace(/^www\./, '');
const digits = (s) => String(s).replace(/\D/g, '');
const last10 = (s) => digits(s).slice(-10);

// index of what we already hold; returns a reason string when the candidate is a duplicate
export function makeDedupe(existing = []) {
  const domains = new Set(), emails = new Set(), phones = new Set(), names = [];
  const add = (l) => {
    domains.add(l.domain);
    (l.emails || []).forEach((e) => emails.add(e.value.toLowerCase()));
    (l.phones || []).forEach((p) => phones.add(last10(p.value)));
    const n = normName(l.name); if (n) names.push(n);
  };
  existing.forEach(add);
  return {
    add,
    check(l) {
      if (domains.has(l.domain)) return 'same domain';
      if ((l.emails || []).some((e) => emails.has(e.value.toLowerCase()))) return 'same email';
      if ((l.phones || []).some((p) => last10(p.value).length === 10 && phones.has(last10(p.value)))) return 'same phone';
      const n = normName(l.name);
      if (n.length >= 4 && names.some((x) => jaroWinkler(n, x) >= 0.94)) return 'similar name';
      return null;
    },
  };
}
