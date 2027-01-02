import { env } from './env.js';

/** Requests carry the sign-in cookie, so only our own website may read the answers. Without an origin it is no browser. */
export function isAllowedOrigin(origin) {
  if (!origin) return true;
  const allowed = [env.FRONTEND_URL, ...env.CORS_ORIGIN.split(',')].map((o) => o.trim().replace(/\/+$/, ''));
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);
  return allowed.includes(origin) || (isLocal && env.NODE_ENV !== 'production');
}
