import dns from 'node:dns/promises';
import net from 'node:net';
import robotsParser from 'robots-parser';
import { config } from '../config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v = ip.toLowerCase();
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') ||
    (v.startsWith('::ffff:') && isPrivateIp(v.slice(7)));
}

// Refuses non-http(s) URLs and hosts that resolve to private networks, so a
// client-supplied URL can't be used to reach our own services.
export async function assertSafeUrl(raw) {
  const u = new URL(raw);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('only http(s) urls are allowed');
  if (config.crawl.allowPrivateHosts) return u;
  const addrs = net.isIP(u.hostname) ? [{ address: u.hostname }] : await dns.lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('host is not allowed');
  return u;
}

async function rawGet(url, accept) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    await assertSafeUrl(current);
    const res = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(config.crawl.timeoutMs),
      headers: { 'user-agent': config.crawl.userAgent, accept },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location'), current).href;
      continue;
    }
    return { res, finalUrl: current };
  }
  throw new Error('too many redirects');
}

async function readCapped(res) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > config.crawl.maxBytes) { await reader.cancel(); break; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Fetches one HTML page politely. Returns null for non-HTML or errors.
export async function getHtml(url) {
  try {
    const { res, finalUrl } = await rawGet(url, 'text/html,application/xhtml+xml');
    if (!res.ok) return null;
    if (!(res.headers.get('content-type') || '').includes('html')) return null;
    return { url: finalUrl, html: await readCapped(res) };
  } catch {
    return null;
  }
}

export async function loadRobots(origin) {
  try {
    const { res } = await rawGet(`${origin}/robots.txt`, 'text/plain');
    const body = res.ok ? await readCapped(res) : '';
    return robotsParser(`${origin}/robots.txt`, body);
  } catch {
    return robotsParser(`${origin}/robots.txt`, '');
  }
}

export { sleep };
