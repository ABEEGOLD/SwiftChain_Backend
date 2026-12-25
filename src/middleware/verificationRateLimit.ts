import { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import env from '../config/env';
import logger from '../config/logger';
import prometheusMetricsService from '../services/prometheusMetricsService';

const onLimited = (scope: 'ip' | 'account') => (req: Request, res: Response): void => {
  const retryAfter = Math.max(1, Math.ceil(env.VERIFY_RATE_LIMIT_WINDOW / 1000));
  res.setHeader('Retry-After', String(retryAfter));
  logger.warn('[VerificationRateLimit] Verification request throttled', {
    scope,
    ip: req.ip,
    accountId: String((req as Request & { user?: { _id?: unknown } }).user?._id ?? ''),
  });
  prometheusMetricsService.recordEscrowVerifyThrottled();
  res.status(429).json({
    status: 'error',
    code: 'VERIFICATION_RATE_LIMITED',
    message: 'Escrow verification rate limit exceeded.',
    retryAfter,
  });
};

const ipLimiter = rateLimit({
  windowMs: env.VERIFY_RATE_LIMIT_WINDOW,
  max: env.VERIFY_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  handler: onLimited('ip'),
});

const accountLimiter = rateLimit({
  windowMs: env.VERIFY_RATE_LIMIT_WINDOW,
  max: env.VERIFY_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req): string =>
    String((req as Request & { user?: { _id?: unknown } }).user?._id ?? req.ip),
  handler: onLimited('account'),
});

export function verificationRateLimit(req: Request, res: Response, next: NextFunction): void {
  ipLimiter(req, res, (ipError?: unknown) => {
    if (ipError) return next(ipError);
    accountLimiter(req, res, next);
  });
}
