import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import env from '../config/env';
import { getPublicEscrowProof } from '../controllers/escrowProofController';
import prometheusMetricsService from '../services/prometheusMetricsService';

const router = Router();

const publicProofLimiter = rateLimit({
  windowMs: env.ESCROW_PUBLIC_PROOF_RATE_WINDOW_MS,
  max: env.ESCROW_PUBLIC_PROOF_RATE_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res): void => {
    prometheusMetricsService.recordEscrowPublicProofThrottled();
    const retryAfter = Math.max(1, Math.ceil(env.ESCROW_PUBLIC_PROOF_RATE_WINDOW_MS / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({
      status: 'error',
      code: 'PUBLIC_PROOF_RATE_LIMITED',
      message: 'Too many public proof requests. Retry after the advertised interval.',
      retryAfter,
    });
  },
});

router.get('/:token', publicProofLimiter, getPublicEscrowProof);

export default router;
