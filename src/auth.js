import crypto from 'node:crypto';
import { pool } from './db.js';
import { config } from './config.js';

export const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');

// Keys are 256 bits of randomness, so a plain SHA-256 is enough to store them.
export function newApiKey() {
  const key = 'ma_' + crypto.randomBytes(32).toString('base64url');
  return { key, prefix: key.slice(0, 10), hash: hashKey(key) };
}

const bearer = (req) => {
  const h = req.get('authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
};

export async function requireWorkspace(req, res, next) {
  try {
    const key = bearer(req);
    if (!key.startsWith('ma_')) return res.status(401).json({ error: 'missing_api_key' });
    const { rows } = await pool.query('select * from lookup_api_key($1)', [hashKey(key)]);
    if (!rows.length) return res.status(401).json({ error: 'invalid_api_key' });
    req.workspaceId = rows[0].workspace_id;
    req.keyId = rows[0].key_id;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAdmin(req, res, next) {
  const given = Buffer.from(req.get('x-admin-key') || '');
  const real = Buffer.from(config.adminKey);
  const ok = real.length > 0 && given.length === real.length && crypto.timingSafeEqual(given, real);
  if (!ok) return res.status(401).json({ error: 'admin_key_required' });
  next();
}
