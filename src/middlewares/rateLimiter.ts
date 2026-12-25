import rateLimit from 'express-rate-limit';
import env from '../config/env';

const isTest = env.NODE_ENV === 'test' || !!process.env.JEST_WORKER_ID;

/** Effectively-unbounded request cap used to disable limiting in tests. */
const TEST_UNLIMITED_MAX = 1_000_000;

/**
 * Strict rate limiter for authentication endpoints (login, register).
 * Prevents brute-force credential attacks.
 * Effectively disabled in test environments to avoid interfering with
 * automated test suites.
 */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: isTest ? TEST_UNLIMITED_MAX : 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    status: 'error',
    message: 'Too many authentication attempts. Please try again after 15 minutes.',
  },
  skipSuccessfulRequests: false,
});

/**
 * Moderate rate limiter for general public API routes.
 * Guards against DDoS and excessive scraping without blocking normal usage.
 * Effectively disabled in test environments.
 */
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: isTest ? TEST_UNLIMITED_MAX : 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    status: 'error',
    message: 'Too many requests. Please slow down and try again shortly.',
  },
});

/**
 * Strict limiter for escrow proof exports (issue #367). Exports produce a
 * signed attestation (and a rendered PDF), so they are capped per actor —
 * keyed by authenticated user id when present, otherwise by IP — well
 * below the general API limit. The factory exists so tests can build a
 * limiter with a tiny cap; the exported instance uses the validated env
 * configuration and is effectively disabled in tests, like the limiters
 * above.
 */
export const createEscrowProofExportLimiter = (
  max: number,
  windowMs: number,
): ReturnType<typeof rateLimit> =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
      const user = (req as { user?: { _id?: unknown; id?: unknown } }).user;
      const userId = user?._id ?? user?.id;
      return userId ? `escrow-proof-export:${String(userId)}` : `escrow-proof-export:${req.ip}`;
    },
    message: {
      status: 'error',
      message: 'Too many escrow proof exports. Please try again later.',
    },
  });

export const escrowProofExportLimiter = createEscrowProofExportLimiter(
  isTest ? TEST_UNLIMITED_MAX : env.ESCROW_PROOF_EXPORT_RATE_LIMIT_MAX,
  env.ESCROW_PROOF_EXPORT_RATE_LIMIT_WINDOW_MS,
);
