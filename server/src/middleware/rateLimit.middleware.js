import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10000, // High limit per IP for real-time telemetry polling
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // Skip rate limiting for telemetry, polling, and local development requests
    if (
      req.path.includes('debug-state') ||
      req.path.includes('health') ||
      req.path.includes('telemetry') ||
      process.env.NODE_ENV === 'development'
    ) {
      return true;
    }
    return false;
  },
  message: {
    success: false,
    message: 'Too many requests from this IP, please try again after 15 minutes',
  },
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many authentication attempts, please try again after 15 minutes',
  },
});

/** Every question can cost a call to the AI model. */
export const askLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'That was a lot of questions in a short time. Try again in a few minutes.',
  },
});

const isDevelopment = () => process.env.NODE_ENV === 'development';

/** Every scan downloads and reads a whole repository. Counted per account, so it goes after the sign-in check. */
export const scanLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: env.SCANS_PER_HOUR,
  keyGenerator: (req) => req.user.id,
  skip: isDevelopment,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'You have started many scans in the last hour. Try again later.',
  },
});

/** A simulation needs no account and can cost a call to the AI model. */
export const simulateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  skip: isDevelopment,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'That was a lot of simulations in a short time. Try again in a few minutes.',
  },
});
