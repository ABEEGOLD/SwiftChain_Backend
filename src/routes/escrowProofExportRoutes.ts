import { Router } from 'express';
import authenticate from '../middleware/authenticate';
import { apiLimiter, escrowProofExportLimiter } from '../middlewares/rateLimiter';
import { escrowProofExportController } from '../controllers/escrowProofExportController';

/**
 * Escrow proof export routes (issue #367).
 *
 * Mounted at /api/v1/escrows by the root router. This is deliberately a
 * separate router from the legacy singular /api/v1/escrow routes: the
 * export/verify pair is the plural, participant-facing surface.
 *
 * Endpoints:
 *   GET /api/v1/escrows/:id/proof/export?format=json|pdf
 *       Signed attestation JSON, or the same attestation rendered as a PDF
 *       with a scannable verification code. Participant or admin only,
 *       rate-limited per actor, and audit-logged.
 *   GET /api/v1/escrows/:id/proof/verify?token=…
 *       Public target of the PDF's verification code. No authentication —
 *       the MAC-protected token is the credential — and rate-limited.
 */
const router = Router();

/**
 * @openapi
 * /v1/escrows/{id}/proof/verify:
 *   get:
 *     tags: [Escrow]
 *     summary: Verify an exported escrow proof (public)
 *     description: |
 *       Target of the scannable verification code printed on the PDF
 *       export. The `token` query parameter is MAC-protected; a valid
 *       token returns the exported escrow summary and whether it still
 *       matches live state. No authentication required.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: token
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Proof verified }
 *       400: { description: Malformed escrow id or token }
 *       403: { description: Token does not verify for this escrow }
 *       404: { description: Escrow not found }
 *       429: { description: Too many verification requests }
 */
router.get(
  '/:id/proof/verify',
  apiLimiter,
  escrowProofExportController.verifyProof.bind(escrowProofExportController),
);

/**
 * @openapi
 * /v1/escrows/{id}/proof/export:
 *   get:
 *     tags: [Escrow]
 *     summary: Export a signed escrow proof attestation
 *     description: |
 *       Returns an HMAC-SHA256 signed attestation of the escrow's state.
 *       `format=json` (default) returns the attestation; `format=pdf`
 *       returns the same attestation rendered as a PDF carrying a
 *       scannable verification code linking to the public verify
 *       endpoint. Escrow participants and admins only; exports are
 *       rate-limited per actor and audit-logged.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: format
 *         schema: { type: string, enum: [json, pdf], default: json }
 *     responses:
 *       200: { description: Signed attestation (JSON) or rendered proof (PDF) }
 *       400: { description: Malformed escrow id or unsupported format }
 *       401: { description: Authentication required }
 *       403: { description: Caller is neither a participant nor an admin }
 *       404: { description: Escrow not found }
 *       429: { description: Too many proof exports }
 */
router.get(
  '/:id/proof/export',
  authenticate,
  escrowProofExportLimiter,
  escrowProofExportController.exportProof.bind(escrowProofExportController),
);

export default router;
