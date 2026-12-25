import { Router } from 'express';
import { escrowController } from '../controllers/escrow.controller';
import { escrowTimelineController } from '../controllers/escrowTimeline.controller';
import validate from '../middleware/validate';
import requireRole from '../middleware/requireRole';
import { requireIdempotencyKey } from '../middlewares/idempotency';
import { fundEscrowBodySchema, verifyEscrowParamsSchema } from '../validators/escrowValidator';
import authenticate from '../middleware/authenticate';
import { verifyEscrow } from '../controllers/escrowController';

/**
 * Escrow routes.
 *
 * Mounted at /api/v1/escrow by the root router.
 *
 * Endpoints:
 *   POST /api/v1/escrow/fund                  — record an on-chain escrow_funded event (idempotent)
 *   GET  /api/v1/escrow/:id/verify             — versioned on-chain verification proof
 *   GET  /api/v1/escrow/delivery/:deliveryId  — escrow record for a delivery
 *   GET  /api/v1/escrow/contract/:contractId  — escrow record for a contract id
 *   GET  /api/v1/escrow/:escrowId/proof       — cached on-chain proof payload for an escrow
 *   GET  /api/v1/escrow/:escrowId/verification — canonical verification DTO
 *   POST /api/v1/escrow/sync                  — manually trigger an escrow_funded indexer poll
 *   POST /api/v1/escrow/release               — release an escrow with distributed locking
 *   GET  /api/v1/escrow/:escrowId/timeline    — proof-bearing escrow activity timeline
 *   GET  /api/v1/escrow/delivery/:deliveryId/timeline
 *                                             — the same timeline, keyed by delivery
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
router.get('/:escrowId/proof', escrowController.getProof.bind(escrowController));
router.get('/:escrowId/verification', escrowController.getVerification.bind(escrowController));

/**
 * @openapi
 * /v1/escrow/delivery/{deliveryId}/timeline:
 *   get:
 *     tags: [Escrow]
 *     summary: Escrow activity timeline for a delivery
 *     description: |
 *       The chronological, proof-bearing history of the escrow guarding a
 *       delivery. Identical in shape to `/v1/escrow/{escrowId}/timeline`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: deliveryId
 *         required: true
 *         schema: { type: string }
 *         description: MongoDB ObjectId of the delivery.
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 25, minimum: 1, maximum: 100 }
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *       - in: query
 *         name: order
 *         schema: { type: string, enum: [asc, desc], default: asc }
 *     responses:
 *       200:
 *         description: Versioned, paginated escrow activity timeline
 *       404:
 *         description: No escrow exists for the delivery
 */
router.get(
  '/delivery/:deliveryId/timeline',
  validate({
    params: escrowTimelineByDeliveryParamsSchema,
    query: escrowTimelineQuerySchema,
  }),
  escrowTimelineController.getByDeliveryId.bind(escrowTimelineController),
);

/**
 * @openapi
 * /v1/escrow/{escrowId}/timeline:
 *   get:
 *     tags: [Escrow]
 *     summary: Escrow activity timeline with on-chain proofs
 *     description: |
 *       Returns every escrow transition — created, funded, disputed, expired,
 *       released, refunded, resolved — in chronological order, each carrying
 *       the on-chain proof that backs it (ledger sequence, event index,
 *       transaction hash, event hash and confirmation count).
 *
 *       Transitions are aggregated from the event correlation layer and the
 *       escrow's own recorded transaction history, ordered by
 *       `(ledgerSequence, eventIndex)` and deduplicated, so a transition
 *       recorded by both the indexer and the API appears exactly once with the
 *       strongest available proof.
 *
 *       The timeline itself is served from the database. Confirmation counts
 *       additionally require the current network ledger height; when the
 *       Soroban RPC node is unreachable the response still succeeds with
 *       `proofDegraded: true` and `confirmations: null`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: escrowId
 *         required: true
 *         schema: { type: string }
 *         description: |
 *           Escrow ObjectId, the id of the delivery it secures, or the Soroban
 *           contract id holding the funds.
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 25, minimum: 1, maximum: 100 }
 *         description: Entries per page.
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *         description: Opaque cursor from a previous response's `pagination.nextCursor`.
 *       - in: query
 *         name: order
 *         schema: { type: string, enum: [asc, desc], default: asc }
 *         description: Chronological (`asc`) or most-recent-first (`desc`).
 *     responses:
 *       200:
 *         description: Versioned, paginated escrow activity timeline
 *       400:
 *         description: Malformed escrow id, cursor or paging parameters
 *       401:
 *         description: Missing or invalid bearer token
 *       404:
 *         description: No escrow matches the supplied identifier
 */
router.get(
  '/:escrowId/timeline',
  validate({
    params: escrowTimelineParamsSchema,
    query: escrowTimelineQuerySchema,
  }),
  escrowTimelineController.getByEscrowId.bind(escrowTimelineController),
);
router.post('/sync', escrowController.sync.bind(escrowController));
router.post('/release', escrowController.release.bind(escrowController));

/**
 * @openapi
 * /v1/escrow/{id}/verify:
 *   get:
 *     tags: [Escrow]
 *     summary: Get a versioned on-chain verification proof for an escrow
 *     description: |
 *       Derives a verification proof from indexed EventLog and EventCorrelation
 *       records. Escrows without on-chain backing are returned as unverified.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Escrow id, delivery id, contract id, or transaction hash.
 *     responses:
 *       200:
 *         description: Escrow verification proof
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                 data:
 *                   $ref: '#/components/schemas/EscrowEventVerificationResponse'
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */

/**
 * @openapi
 * /v1/escrows/{id}/verify:
 *   get:
 *     tags: [Escrow]
 *     summary: Get a versioned on-chain verification proof for an escrow (plural alias)
 *     description: |
 *       Alias of `/v1/escrow/{id}/verify`. Derives a verification proof from
 *       indexed EventLog and EventCorrelation records.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Escrow id, delivery id, contract id, or transaction hash.
 *     responses:
 *       200:
 *         description: Escrow verification proof
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                 data:
 *                   $ref: '#/components/schemas/EscrowEventVerificationResponse'
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */

/** Router exposing only the plural `/v1/escrows/:id/verify` alias. */
export const escrowVerificationRoutes = Router();
escrowVerificationRoutes.use(authenticate);
escrowVerificationRoutes.get('/:id/verify', verifyEscrow);

export default router;
