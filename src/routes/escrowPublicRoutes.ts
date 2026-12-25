import { Router } from 'express';
import { escrowController } from '../controllers/escrow.controller';

/**
 * Public escrow proof-verification routes.
 *
 * Mounted at /api/v1/escrow before the authenticated escrow router. Every
 * public call is written to the verification audit trail with its inferred IP,
 * user agent, and a hashed token fingerprint.
 */
const router = Router();

/** Public verification request. */
router.get('/public/:escrowId/verify', escrowController.verifyPublic.bind(escrowController));

/** Public proof view. */
router.get('/public/:escrowId/proof', escrowController.viewPublicProof.bind(escrowController));

export default router;
