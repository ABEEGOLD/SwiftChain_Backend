import { Router } from 'express';
import { escrowController } from '../controllers/escrow.controller';
import validate from '../middleware/validate';
import { requireIdempotencyKey } from '../middlewares/idempotency';
import { fundEscrowBodySchema, verifyEscrowParamsSchema } from '../validators/escrowValidator';
import authenticate from '../middleware/authenticate';

/**
 * Escrow routes.
 *
 * Mounted at /api/v1/escrow by the root router.
 *
 * Endpoints:
 *   POST /api/v1/escrow/fund                  — record an on-chain escrow_funded event (idempotent)
 *   GET  /api/v1/escrow/delivery/:deliveryId  — escrow record for a delivery
 *   GET  /api/v1/escrow/contract/:contractId  — escrow record for a contract id
 *   GET  /api/v1/escrow/contract/:contractId/verify — verify escrow against on-chain balance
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

/**
 * @openapi
 * /v1/escrow/contract/{contractId}/verify:
 *   get:
 *     tags: [Escrow]
 *     summary: Verify an escrow against its on-chain contract balance
 *     description: |
 *       Loads the escrow from MongoDB, resolves whether the funding asset is
 *       native XLM or an issued asset, reads the matching Stellar Asset
 *       Contract balance from Soroban RPC, and compares it with the stored
 *       amount. Amounts are returned with explicit 7-decimal display values.
 *       Unknown or incomplete asset metadata returns `verified: false` with a
 *       reason instead of guessing a balance source.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: contractId
 *         required: true
 *         schema:
 *           type: string
 *         description: Valid Soroban contract address (`C...`).
 *     responses:
 *       200:
 *         description: Verification result (see `verified` and `reason`).
 *       400:
 *         description: Missing or invalid contract id.
 *       401:
 *         description: Missing or invalid JWT.
 *       404:
 *         description: Escrow not found for contract.
 *       422:
 *         description: Stored escrow has an invalid contract id or amount.
 *       502:
 *         description: Soroban RPC balance read failed.
 */
router.get(
  '/contract/:contractId/verify',
  validate({ params: verifyEscrowParamsSchema }),
  escrowController.verify.bind(escrowController),
);

router.get('/delivery/:deliveryId', escrowController.getByDelivery.bind(escrowController));
router.get('/contract/:contractId', escrowController.getByContract.bind(escrowController));
router.get('/:escrowId/verification', escrowController.getVerification.bind(escrowController));
router.post('/sync', escrowController.sync.bind(escrowController));
router.post('/release', escrowController.release.bind(escrowController));

export default router;
