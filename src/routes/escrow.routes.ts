import { Router } from 'express';
import { escrowController } from '../controllers/escrow.controller';
import { escrowTimelineController } from '../controllers/escrowTimeline.controller';
import validate from '../middleware/validate';
import requireRole from '../middleware/requireRole';
import { requireIdempotencyKey } from '../middlewares/idempotency';
import { escrowAttestationParamsSchema, fundEscrowBodySchema } from '../validators/escrowValidator';
import authenticate from '../middleware/authenticate';
import { exportEscrowProof } from '../controllers/escrowProofExportController';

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
 * /v1/escrow/release/redeem:
 *   post:
 *     tags: [Escrow]
 *     summary: Redeem a release pre-approval and release the escrow
 *     description: |
 *       Consumes a pre-approval token minted by
 *       `/v1/escrow/{escrowId}/release/preapprove` and releases the escrow it
 *       is bound to.
 *
 *       The nonce is consumed atomically before the release is delegated, so a
 *       replay is rejected even if the first attempt's release later fails.
 *       Release itself still runs through the existing Redlock-guarded path,
 *       which remains the single serialisation point between a redeem and a
 *       manual release.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, transactionHash]
 *             properties:
 *               token:
 *                 type: string
 *                 description: The pre-approval token.
 *               transactionHash:
 *                 type: string
 *                 description: Hash of the on-chain release operation.
 *               ledger:
 *                 type: integer
 *                 description: Ledger sequence, for the audit trail.
 *     responses:
 *       200:
 *         description: Pre-approval redeemed and escrow released
 *       400:
 *         description: Malformed token or body
 *       401:
 *         description: Token is invalid, unsigned or expired
 *       403:
 *         description: Caller is not a driver or admin
 *       409:
 *         description: Pre-approval has already been redeemed
 *       503:
 *         description: Redis unavailable, so single-use cannot be enforced
 */
router.post(
  '/release/redeem',
  requireRole(UserRole.DRIVER, UserRole.ADMIN),
  validate({ body: redeemPreapprovalBodySchema }),
  escrowReleasePreapprovalController.redeem.bind(escrowReleasePreapprovalController),
);

/**
 * @openapi
 * /v1/escrow/{escrowId}/release/preapprove:
 *   post:
 *     tags: [Escrow]
 *     summary: Mint a one-time release pre-approval after a verified handoff
 *     description: |
 *       Issues a short-lived, signed pre-approval bound to one escrow and one
 *       nonce, which the release flow redeems exactly once. Intended to be
 *       called after a successful QR handoff, so the frontend can trigger the
 *       release without re-asserting authorization.
 *
 *       Requires proof of delivery to be on record **and** its attestation to
 *       verify. Three guards back the token: an HMAC signature over the
 *       payload, a Redis TTL on the nonce, and atomic deletion of that nonce on
 *       redemption.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: escrowId
 *         required: true
 *         schema: { type: string }
 *         description: Escrow ObjectId or Soroban contract id.
 *     responses:
 *       201:
 *         description: Pre-approval issued
 *       403:
 *         description: Caller is not a driver or admin
 *       404:
 *         description: No escrow matches the supplied identifier
 *       409:
 *         description: Escrow is not in a releasable state
 *       422:
 *         description: Proof of delivery missing or its attestation failed to verify
 *       503:
 *         description: Redis unavailable, so single-use cannot be enforced
 */
router.post(
  '/:escrowId/release/preapprove',
  requireRole(UserRole.DRIVER, UserRole.ADMIN),
  validate({ params: issuePreapprovalParamsSchema }),
  escrowReleasePreapprovalController.issue.bind(escrowReleasePreapprovalController),
);

export default router;
