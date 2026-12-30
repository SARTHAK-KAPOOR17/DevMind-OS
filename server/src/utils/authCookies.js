import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

const ACCESS_COOKIE = 'devmind_token';
const REFRESH_COOKIE = 'refresh_token';
/** Name used by earlier versions for a second copy of the access token. Only cleared now. */
const LEGACY_ACCESS_COOKIE = 'token';

const isProduction = env.NODE_ENV === 'production';

/**
 * In production the website and this API can be on different domains, and browsers only send a
 * cookie across domains when it is `SameSite=None; Secure`. Locally `lax` is enough, and so it is when the website
 * passes API calls on itself: then COOKIE_SAME_SITE says so.
 */
const baseOptions = {
  httpOnly: true,
  secure: isProduction,
  sameSite: env.COOKIE_SAME_SITE,
};

/** The cookie lives exactly as long as the token inside it. */
const expiryOf = (token) => {
  const exp = jwt.decode(token)?.exp;
  return exp ? new Date(exp * 1000) : undefined;
};

export const setAuthCookies = (res, tokens) => {
  res.cookie(ACCESS_COOKIE, tokens.accessToken, { ...baseOptions, expires: expiryOf(tokens.accessToken) });
  if (tokens.refreshToken) {
    res.cookie(REFRESH_COOKIE, tokens.refreshToken, { ...baseOptions, expires: expiryOf(tokens.refreshToken) });
  }
};

export const clearAuthCookies = (res) => {
  for (const name of [ACCESS_COOKIE, REFRESH_COOKIE, LEGACY_ACCESS_COOKIE]) {
    res.clearCookie(name, baseOptions);
  }
};

/**
 * A token is a text. Anything else, which a JSON body or a `j:` cookie can carry, would be read by the database as a
 * condition, such as "every session but the empty one".
 */
const asToken = (value) => (typeof value === 'string' && value ? value : undefined);

export const readAccessToken = (req) => {
  const cookie = asToken(req.cookies?.[ACCESS_COOKIE]);
  if (cookie) return cookie;
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
};

export const readRefreshToken = (req) =>
  asToken(req.cookies?.[REFRESH_COOKIE]) ?? asToken(req.body?.refreshToken);
