import nodemailer from 'nodemailer';
import { config } from '../config.js';

let override = null;
let cached = null;
export const setTransport = (t) => { override = t; };

// Returns null when no mail service is configured. Messages are then marked
// "dry_run" and nothing leaves the server.
export function getTransport() {
  if (override) return override;
  if (!config.mail.smtpUrl) return null;
  cached ||= nodemailer.createTransport(config.mail.smtpUrl, { pool: true, maxConnections: 2 });
  return cached;
}
