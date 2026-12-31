import { createHash, timingSafeEqual } from 'crypto';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

const digest = (value) => createHash('sha256').update(value).digest();
let reported = false;

/** Whether the website passed this request on. It adds a secret (vercel.json). True for everything while none is set. */
export function isFromWebsite(req) {
  if (!env.WEBSITE_SECRET) return true;
  const sent = req.headers['x-website-secret'];
  if (typeof sent === 'string' && timingSafeEqual(digest(sent), digest(env.WEBSITE_SECRET))) return true;
  if (!reported) {
    reported = true;
    logger.warn('A request without the right WEBSITE_SECRET was refused. If the website does not work, compare the value there and here.');
  }
  return false;
}

/** /health stays open: the host asks there whether the server is alive. */
export function onlyFromWebsite(req, res, next) {
  if (req.path === '/health' || isFromWebsite(req)) return next();
  res.status(403).json({ success: false, code: 'WEBSITE_ONLY', message: 'Open this app through its website.' });
}
