import * as cheerio from 'cheerio';

const SOCIAL = {
  instagram: /^(?:www\.)?instagram\.com$/,
  facebook: /^(?:www\.|m\.)?facebook\.com$/,
  x: /^(?:www\.)?(?:x|twitter)\.com$/,
  linkedin: /^(?:www\.)?linkedin\.com$/,
  tiktok: /^(?:www\.)?tiktok\.com$/,
  youtube: /^(?:www\.)?youtube\.com$/,
};
const SKIP_SOCIAL_PATHS = /^\/(share|sharer|intent|dialog|plugins|tr|login|signup|hashtag|explore|watch|embed)/i;

export function parsePage(html, url) {
  const $ = cheerio.load(html);
  const title = $('title').first().text().trim();
  const metaDescription = $('meta[name="description"]').attr('content')?.trim() ||
    $('meta[property="og:description"]').attr('content')?.trim() || '';
  const jsonLd = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const parsed = JSON.parse($(el).text());
      jsonLd.push(...(Array.isArray(parsed) ? parsed : parsed['@graph'] || [parsed]));
    } catch { /* ignore bad JSON-LD */ }
  });

  const links = [];
  $('a[href]').each((_, el) => {
    try { links.push({ href: new URL($(el).attr('href'), url).href, text: $(el).text().trim().slice(0, 80) }); } catch { /* bad href */ }
  });
  const mailtos = $('a[href^="mailto:"]').map((_, el) => $(el).attr('href').slice(7).split('?')[0].trim()).get();
  const tels = $('a[href^="tel:"]').map((_, el) => $(el).attr('href').slice(4).trim()).get();

  $('script, style, noscript, svg, iframe, form').remove();
  const text = $('body').text().replace(/\s+/g, ' ').trim().slice(0, 20_000);
  return { url, title, metaDescription, jsonLd, links, mailtos, tels, text };
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const PHONE_RE = /(?:\+?234|0)[\s-]?[789][01]\d[\s-]?\d{3}[\s-]?\d{4}|\+\d{1,3}[\s-]?\(?\d{1,4}\)?(?:[\s-]?\d{2,4}){2,4}/g;
const BAD_EMAIL_TLD = /\.(png|jpe?g|gif|webp|svg|css|js)$/i;

const digits = (s) => s.replace(/\D/g, '');

// Deterministic field extraction. Every value keeps the page it came from, so
// the approval screen can show where a fact came from.
export function extractFields(pages, origin) {
  const emails = new Map(), phones = new Map(), socials = {};
  const add = (map, key, value, source) => { if (!map.has(key)) map.set(key, { value, source }); };

  for (const p of pages) {
    for (const m of p.mailtos) if (!BAD_EMAIL_TLD.test(m)) add(emails, m.toLowerCase(), m.toLowerCase(), p.url);
    for (const m of p.text.match(EMAIL_RE) || []) if (!BAD_EMAIL_TLD.test(m)) add(emails, m.toLowerCase(), m.toLowerCase(), p.url);
    for (const t of p.tels) { const d = digits(t); if (d.length >= 9 && d.length <= 15) add(phones, d, t, p.url); }
    for (const m of p.text.match(PHONE_RE) || []) {
      const d = digits(m);
      if (d.length >= 10 && d.length <= 15) add(phones, d, m.trim(), p.url);
    }
    for (const l of p.links) {
      let u; try { u = new URL(l.href); } catch { continue; }
      for (const [name, re] of Object.entries(SOCIAL)) {
        if (re.test(u.hostname) && u.pathname.length > 1 && !SKIP_SOCIAL_PATHS.test(u.pathname) && !socials[name]) {
          socials[name] = { value: `${u.origin}${u.pathname.replace(/\/$/, '')}`, source: p.url };
        }
      }
    }
  }

  // Schema.org has hundreds of business types (Bakery, Restaurant, Clinic...), so
  // take the first entity that is not obviously something else and has a name or address.
  const NOT_BUSINESS = /WebSite|WebPage|Breadcrumb|Person|Product|Article|Posting|Image|Search|Offer|Review|FAQ|ItemList|Rating|Video|Event/i;
  const ld = pages.flatMap((p) => p.jsonLd.map((o) => ({ o, source: p.url })))
    .find(({ o }) => o && o['@type'] && !NOT_BUSINESS.test([].concat(o['@type']).join(',')) && (o.name || o.address));
  const home = pages[0];
  const name = ld?.o.name || home?.title?.split(/[|\-–—]/)[0].trim() || new URL(origin).hostname;
  const addr = ld?.o.address;
  const address = typeof addr === 'string' ? addr
    : addr ? [addr.streetAddress, addr.addressLocality, addr.addressRegion, addr.addressCountry].filter(Boolean).join(', ') : '';

  return {
    name: { value: name, source: ld?.source || home?.url },
    description: home?.metaDescription ? { value: home.metaDescription, source: home.url } : null,
    address: address ? { value: address, source: ld.source } : null,
    emails: [...emails.values()].slice(0, 5),
    phones: [...phones.values()].slice(0, 5),
    socials,
  };
}

const PRIORITY = /(about|contact|service|product|pricing|price|plan|solution|offer|shop|store|team|faq|work|portfolio|feature)/i;
export const linkScore = (href) => (PRIORITY.test(new URL(href).pathname) ? 0 : 1);

export function chunkText(text, size = 800, overlap = 120) {
  const out = [];
  for (let i = 0; i < text.length; i += size - overlap) {
    const piece = text.slice(i, i + size).trim();
    if (piece.length > 40) out.push(piece);
    if (i + size >= text.length) break;
  }
  return out;
}
