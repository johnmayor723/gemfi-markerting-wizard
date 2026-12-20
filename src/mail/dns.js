import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { config } from '../config.js';
import { encrypt } from './crypto.js';

export function newDkimKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    selector: 'ma' + new Date().toISOString().slice(0, 7).replace('-', ''),
    publicB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateEnc: encrypt(privateKey.export({ type: 'pkcs8', format: 'pem' })),
  };
}

// The three records a client adds at their DNS host.
export function dnsRecords(d) {
  const include = config.mail.spfInclude;
  return [
    { type: 'TXT', name: d.domain, purpose: 'SPF', value: `v=spf1 ${include ? `include:${include} ` : ''}~all`,
      note: include ? 'If the domain already has an SPF record, add the include to it; a domain may have only one.' : 'SPF_INCLUDE is not set on the server: use the include your mail service gives you.' },
    { type: 'TXT', name: `${d.dkim_selector}._domainkey.${d.domain}`, purpose: 'DKIM', value: `v=DKIM1; k=rsa; p=${d.dkim_public}` },
    { type: 'TXT', name: `_dmarc.${d.domain}`, purpose: 'DMARC',
      value: `v=DMARC1; p=none; adkim=s; aspf=s${config.mail.dmarcReportTo ? `; rua=mailto:${config.mail.dmarcReportTo}` : ''}`,
      note: 'Start with p=none. Move to p=quarantine after two clean weeks of reports.' },
  ];
}

const flat = (recs) => recs.map((r) => r.join('')).filter(Boolean);
const defaultResolver = { txt: (name) => dns.resolveTxt(name).then(flat).catch(() => []) };

// Proves the client controls the domain (our DKIM key is published there) and
// that SPF and DMARC exist. DKIM and DMARC are required; SPF must include the sender.
export async function verifyDomain(d, resolver = defaultResolver) {
  const [apex, dkim, dmarc] = await Promise.all([
    resolver.txt(d.domain), resolver.txt(`${d.dkim_selector}._domainkey.${d.domain}`), resolver.txt(`_dmarc.${d.domain}`),
  ]);
  const spf = apex.find((t) => /^v=spf1\b/i.test(t));
  const include = config.mail.spfInclude;
  const checks = {
    spf: { ok: !!spf && (!include || spf.includes(`include:${include}`)), found: spf || null },
    dkim: { ok: dkim.some((t) => t.replace(/\s+/g, '').includes(`p=${d.dkim_public}`)), found: dkim[0] ? 'record present' : null },
    dmarc: { ok: dmarc.some((t) => /^v=DMARC1\b/i.test(t)), found: dmarc[0] || null },
  };
  return { ok: checks.spf.ok && checks.dkim.ok && checks.dmarc.ok, checks };
}
