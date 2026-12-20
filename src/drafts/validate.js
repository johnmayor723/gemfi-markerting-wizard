// Checks every draft before a person sees the approve button. "block" flags stop
// approval until the text is fixed; "warn" flags are shown next to the draft.
const BANNED = /\b(guarantee[ds]?|risk[- ]free|100\s?%|act now|urgent(ly)?|winner|congratulations|free money|dear sir|limited time|no obligation)\b/i;
const NUM = /\d[\d,.]*\d|\d/g;
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
const PHONE_RE = /(?:\+?\d[\d\s().-]{8,}\d)/g;
const words = (s) => (String(s).toLowerCase().match(/[a-z0-9']+/g) || []);
const digits = (s) => String(s).replace(/\D/g, '');

export const LIMITS = { email: 170, dm: 70, comment: 60, chat: 120 };

export function validateDraft({ subject, body, claims, facts }, ctx) {
  const flags = [];
  const text = `${subject || ''}\n${body}`;
  const factText = facts.map((f) => f.text).join(' ');
  const factDigits = new Set((factText.match(NUM) || []).map(digits));
  const allowed = (ctx.allowedContacts || []).map((a) => a.toLowerCase());

  for (const n of text.match(NUM) || []) {
    if (!factDigits.has(digits(n))) { flags.push({ level: 'block', code: 'unsupported_number', detail: `"${n}" is not in any source fact` }); break; }
  }
  const m = text.match(BANNED);
  if (m) flags.push({ level: 'block', code: 'banned_phrase', detail: `"${m[0]}" reads like spam or a promise` });

  const extras = [...(text.match(URL_RE) || []), ...(text.match(EMAIL_RE) || [])].filter((x) => !allowed.some((a) => x.toLowerCase().includes(a)));
  for (const p of text.match(PHONE_RE) || []) if (!allowed.some((a) => digits(a) && digits(a).endsWith(digits(p).slice(-9)))) extras.push(p);
  if (extras.length) flags.push({ level: 'block', code: 'unknown_contact', detail: `contact detail not from the client's own profile: ${extras[0]}` });
  if ((ctx.channel === 'dm' || ctx.channel === 'comment') && (text.match(URL_RE) || []).length) flags.push({ level: 'block', code: 'link_in_dm', detail: 'direct messages and comments must not contain links' });

  if (words(body).length > LIMITS[ctx.channel]) flags.push({ level: 'block', code: 'too_long', detail: `over ${LIMITS[ctx.channel]} words` });
  if (ctx.sellerName && !words(body).join(' ').includes(words(ctx.sellerName).join(' '))) {
    flags.push({ level: 'block', code: 'missing_sender', detail: `the message must name the sender (${ctx.sellerName})` });
  }
  if (ctx.channel === 'email' && !subject?.trim()) flags.push({ level: 'block', code: 'missing_subject', detail: 'email needs a subject' });

  // sentences that no claim covers: a warning, so the person can check them
  const covered = (s) => {
    const sw = new Set(words(s));
    return claims.some((c) => { const cw = words(c.text); return cw.length && cw.filter((w) => sw.has(w)).length / Math.min(cw.length, sw.size || 1) >= 0.5; });
  };
  const loose = body.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => words(s).length > 5 && !s.endsWith('?') && !covered(s));
  if (loose.length) flags.push({ level: 'warn', code: 'unsourced_sentence', detail: loose[0].slice(0, 160) });
  return flags;
}

export const hasBlock = (flags) => flags.some((f) => f.level === 'block');
