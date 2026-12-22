import { Router } from 'express';
import { escrowController } from '../controllers/escrow.controller';
import validate from '../middleware/validate';
import { requireIdempotencyKey } from '../middlewares/idempotency';
import { escrowAttestationParamsSchema, fundEscrowBodySchema } from '../validators/escrowValidator';
import authenticate from '../middleware/authenticate';

/**
 * Escrow routes.
 *
 * Mounted at /api/v1/escrow by the root router.
 *
 * Endpoints:
 *   POST /api/v1/escrow/fund                  — record an on-chain escrow_funded event (idempotent)
 *   GET  /api/v1/escrow/:id/attestation       — signed status attestation (digest + signature)
 *   GET  /api/v1/escrow/:id/verify            — alias returning the signed status attestation
 *   GET  /api/v1/escrow/delivery/:deliveryId  — escrow record for a delivery
 *   GET  /api/v1/escrow/contract/:contractId  — escrow record for a contract id
 *   GET  /api/v1/escrow/:escrowId/verification — canonical verification DTO
 *   POST /api/v1/escrow/sync                  — manually trigger an escrow_funded indexer poll
 *   POST /api/v1/escrow/release               — release an escrow with distributed locking
 */
const router = Router();

/**
 * @openapi
 * /v1/escrow/fund:
 *   post:
 *     tags: [Escrow]
 *     summary: Fund (record) an escrow for a delivery
 *     description: |
 *       Records an on-chain `escrow_funded` event against a delivery and
 *       marks the delivery as FUNDED.
 *
 *       This endpoint requires an `Idempotency-Key` header (UUID v4
 *       recommended).  Submitting the same key a second time returns the
 *       original response without re-executing the operation, preventing
 *       duplicate charges on network retries.
 *
 *       The endpoint is also idempotent at the transaction level: replaying
 *       the same `transactionHash` is a no-op regardless of the
 *       Idempotency-Key.
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: |
 *           Unique key (UUID v4 recommended) scoped to this request.
 *           Duplicate requests with the same key return the cached response.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/FundEscrowRequest'
 *     responses:
 *       201:
 *         description: Escrow funded and delivery status set to FUNDED
 *         headers:
 *           Idempotency-Key-Status:
 *             schema:
 *               type: string
 *               enum: [completed, failed]
 *             description: Lifecycle state of the idempotency record.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EscrowResponse'
 *       409:
 *         description: |
 *           Duplicate idempotency key while the original request is still
 *           in-flight, or a conflicting escrow already exists.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       422:
 *         description: Missing or malformed Idempotency-Key header
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
/**
 * @openapi
 * /v1/escrow/delivery/{deliveryId}:
 *   get:
 *     tags: [Escrow]
 *     summary: Verify escrow by delivery
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: deliveryId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Versioned escrow verification DTO
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/EscrowVerificationResponse'
 *       503:
 *         description: Soroban RPC is unavailable or attestation is not configured
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ApiError'
 */
/**
 * @openapi
 * /v1/escrow/contract/{contractId}:
 *   get:
 *     tags: [Escrow]
 *     summary: Verify escrow by contract
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: contractId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Versioned escrow verification DTO
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/EscrowVerificationResponse'
 *       503:
 *         description: Soroban RPC is unavailable or attestation is not configured
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ApiError'
 */
/**
 * @openapi
 * /v1/escrow/{escrowId}/verification:
 *   get:
 *     tags: [Escrow]
 *     summary: Verify escrow by MongoDB or contract id
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: escrowId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Versioned escrow verification DTO
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/EscrowVerificationResponse'
 *       503:
 *         description: Soroban RPC is unavailable or attestation is not configured
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ApiError'
 */
router.use(authenticate);

router.post(
  '/fund',
  requireIdempotencyKey,
  validate({ body: fundEscrowBodySchema }),
  escrowController.fund.bind(escrowController),
);

// Every escrow endpoint, including fund, requires a valid JWT.

router.get('/delivery/:deliveryId', escrowController.getByDelivery.bind(escrowController));
router.get('/contract/:contractId', escrowController.getByContract.bind(escrowController));

/**
 * @openapi
 * /v1/escrow/{id}/attestation:
 *   get:
 *     tags: [Escrow]
 *     summary: Get a signed escrow status attestation
 *     description: |
 *       Returns a tamper-evident snapshot of the persisted escrow status
 *       (status, balance, ledger, timestamps and recorded transactions) together
 *       with its canonical SHA-256 digest and Ed25519 signature.
 *
 *       Canonical payload serialization is UTF-8 JSON with object keys sorted
 *       lexicographically at every depth. `digest` is the lowercase hex SHA-256
 *       of that canonical JSON, `signature` is the base64 Ed25519 signature over
 *       the raw digest bytes, and `publicKeyFingerprint` is the lowercase hex
 *       SHA-256 of the signer's raw 32-byte Ed25519 public key.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Escrow MongoDB ObjectId or Soroban contract id (`C...`).
 *     responses:
 *       200:
 *         description: Signed escrow status attestation
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EscrowAttestationResponse'
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       503:
 *         description: Escrow attestation signing key is not configured or invalid
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get(
  '/:id/attestation',
  validate({ params: escrowAttestationParamsSchema }),
  escrowController.getAttestation.bind(escrowController),
);

/**
 * @openapi
 * /v1/escrow/{id}/verify:
 *   get:
 *     tags: [Escrow]
 *     summary: Verify escrow status and return its signed attestation
 *     description: |
 *       Alias of `GET /v1/escrow/{id}/attestation`. Returns the signed escrow
 *       status attestation containing `payload`, `digest`, `signature`,
 *       `algorithm` and `publicKeyFingerprint`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Escrow MongoDB ObjectId or Soroban contract id (`C...`).
 *     responses:
 *       200:
 *         description: Signed escrow status attestation
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EscrowAttestationResponse'
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       503:
 *         description: Escrow attestation signing key is not configured or invalid
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get(
  '/:id/verify',
  validate({ params: escrowAttestationParamsSchema }),
  escrowController.getAttestation.bind(escrowController),
);

router.get('/:escrowId/verification', escrowController.getVerification.bind(escrowController));
router.post('/sync', escrowController.sync.bind(escrowController));
router.post('/release', escrowController.release.bind(escrowController));

export default router;
