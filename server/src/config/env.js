import dotenv from 'dotenv';

// Otherwise Windows looks for git.exe in the working directory first, where a downloaded repository could have planted one.
process.env.NoDefaultCurrentDirectoryInExePath = '1';

// The process that reads code is given no secrets, and must not read them from .env either.
if (!process.env.DEVMIND_CODE_PROCESS) dotenv.config();

const positive = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) >= 1 ? Math.floor(Number(value)) : fallback);
const oneOf = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

export const env = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: parseInt(process.env.PORT || '4000', 10),

  DATABASE_URL: process.env.DATABASE_URL || '',

  JWT_SECRET: process.env.JWT_SECRET || '',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '7d',

  REFRESH_TOKEN_SECRET: process.env.REFRESH_TOKEN_SECRET || '',
  REFRESH_TOKEN_EXPIRES_IN: process.env.REFRESH_TOKEN_EXPIRES_IN || '7d',

  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || '',
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || '',
  GOOGLE_CALLBACK_URL: process.env.GOOGLE_CALLBACK_URL || '',

  GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID || '',
  GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET || '',
  GITHUB_CALLBACK_URL: process.env.GITHUB_CALLBACK_URL || '',

  FRONTEND_URL: process.env.FRONTEND_URL || '',
  CORS_ORIGIN: process.env.CORS_ORIGIN || '',
  /** How many proxies stand in front of the server. Their word on who the visitor is gets believed, nobody else's. */
  TRUST_PROXY: Number(process.env.TRUST_PROXY) || 0,
  /** What the website adds to every request it passes on. Once set, the server answers nobody else. */
  WEBSITE_SECRET: (process.env.WEBSITE_SECRET || '').trim(),

  /** 'lax' when the website passes API calls on to the server itself. 'none' lets another domain send the cookie. */
  COOKIE_SAME_SITE: oneOf(process.env.COOKIE_SAME_SITE, ['lax', 'none', 'strict'], process.env.NODE_ENV === 'production' ? 'none' : 'lax'),

  /** Memory for reading the code of a project. Below 1024 the server does one heavy thing at a time. */
  SCAN_MEMORY_MB: positive(process.env.SCAN_MEMORY_MB, 2048),
  SCAN_TIME_LIMIT_S: positive(process.env.SCAN_TIME_LIMIT_S, 300),
  /** The largest repository that is downloaded, in the size GitHub gives. */
  MAX_REPOSITORY_MB: positive(process.env.MAX_REPOSITORY_MB, 1000),
  /** Per account. */
  SCANS_PER_HOUR: positive(process.env.SCANS_PER_HOUR, 30),

  /** Where Prometheus reads how the app is doing. Off when empty; must not be reachable from the internet. */
  METRICS_PORT: Number(process.env.METRICS_PORT) || 0,

  /** The experimental search for bugs. Off unless this says 'on'. */
  BUG_FINDER: process.env.BUG_FINDER === 'on',

  AI_PROVIDER: process.env.AI_PROVIDER || 'gemini',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
};