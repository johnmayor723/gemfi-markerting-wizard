import crypto from 'node:crypto';
import { config } from '../config.js';

const key = () => crypto.createHash('sha256').update(config.mail.secretKey).digest();

export function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
export function decrypt(blob) {
  const b = Buffer.from(blob, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

// Unsubscribe links carry a signed token so nobody can unsubscribe other people's mail.
const sign = (s) => crypto.createHmac('sha256', config.mail.secretKey).update(s).digest('base64url').slice(0, 22);
export const makeUnsubToken = (messageId) => `${Buffer.from(messageId).toString('base64url')}.${sign(messageId)}`;
export function readUnsubToken(token) {
  const [a, sig] = String(token).split('.');
  if (!a || !sig) return null;
  const id = Buffer.from(a, 'base64url').toString();
  const ok = sig.length === 22 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(id)));
  return ok ? id : null;
}
