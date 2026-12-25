import { Router } from 'express';
import authenticate from '../middleware/authenticate';
import requireRole from '../middleware/requireRole';
import { buildQueryOptions } from '../middlewares/queryMiddleware';
import {
  listFlaggedEscrows,
  resolveFlaggedEscrow,
  retryExpiredEscrow,
} from '../controllers/escrowController';
import { getEscrowLedger } from '../controllers/adminEscrowController';
import { UserRole } from '../interfaces/IUser';
import { listEscrowsByVerificationSchema } from '../controllers/escrowProofController';

/** Admin escrow review/resolution. Mounted at /api/v1/admin/escrows by the root router. */
const router = Router();

router.use(authenticate);
router.use(requireRole(UserRole.ADMIN));

router.get('/verification-schemas', listEscrowsByVerificationSchema);

/**
 * @openapi
 * /v1/admin/escrows/flagged:
 *   get:
 *     tags: [Admin]
 *     summary: List escrows flagged for admin review
 *     description: Admin-only. Disputed, expired, and suspicious escrows, paginated.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: type
 *         schema:
 *           type: string
 *           enum: [disputed, expired, suspicious]
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 *       - in: query
 *         name: sort
 *         schema: { type: string, example: '-updatedAt' }
 *     responses:
 *       200:
 *         description: Paginated list of flagged escrows
 *       403:
 *         description: Caller is not an admin
 */
router.get(
  '/flagged',
  buildQueryOptions({
    sortableFields: ['updatedAt', 'createdAt', 'flaggedAt', 'expiresAt', 'amount'],
    filterableFields: {},
    defaultSort: { updatedAt: -1 },
    defaultLimit: 20,
    maxLimit: 100,
  }),
  listFlaggedEscrows,
);

/**
 * @openapi
 * /v1/admin/escrows/reconciliation:
 *   get:
 *     tags: [Admin]
 *     summary: List escrow reconciliation outcomes
 *     description: >
 *       Admin-only. Paginated audit-log view of reconciliation outcomes
 *       (`repaired`, `mismatch`, `error`), newest first.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: outcome
 *         schema:
 *           type: string
 *           enum: [repaired, mismatch, error]
 *       - in: query
 *         name: escrowId
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 *     responses:
 *       200:
 *         description: Paginated reconciliation outcomes
 *       400:
 *         description: Invalid query parameters
 *       403:
 *         description: Caller is not an admin
 */
router.get('/reconciliation', listReconciliationOutcomes);

/**
 * @openapi
 * /v1/admin/escrows/reconciliation/run:
 *   post:
 *     tags: [Admin]
 *     summary: Run escrow reconciliation on demand
 *     description: >
 *       Admin-only. Reconciles a single escrow when `escrowId` is supplied,
 *       otherwise sweeps all active contract-backed escrows.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               escrowId:
 *                 type: string
 *     responses:
 *       200:
 *         description: Reconciliation result or batch report
 *       400:
 *         description: Invalid request body
 *       403:
 *         description: Caller is not an admin
 *       404:
 *         description: Escrow not found
 */
router.post('/reconciliation/run', runReconciliation);

/**
 * @openapi
 * /v1/admin/escrows/{id}/resolve:
 *   patch:
 *     tags: [Admin]
 *     summary: Resolve a flagged escrow
 *     description: >
 *       Admin-only. Release to driver, refund to payer, or keep locked (with a
 *       fresh expiry). Terminal escrows cannot be resolved. Audit-logged.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [resolution, reason]
 *             properties:
 *               resolution:
 *                 type: string
 *                 enum: [release_to_driver, refund_to_payer, keep_locked]
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Escrow resolved
 *       400:
 *         description: Invalid resolution, reason, or escrow id
 *       404:
 *         description: Escrow not found
 *       409:
 *         description: Escrow is in a terminal status
 */
router.patch('/:id/resolve', resolveFlaggedEscrow);

/**
 * @openapi
 * /v1/admin/escrows/{id}/expired/retry:
 *   post:
 *     tags: [Admin]
 *     summary: Re-fund or cancel an expired escrow
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [action, reason]
 *             properties:
 *               action:
 *                 type: string
 *                 enum: [refund, cancel]
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Expired escrow re-funded or cancelled
 *       409:
 *         description: Escrow is not expired
 */
router.post('/:id/expired/retry', retryExpiredEscrow);

/**
 * @openapi
 * /v1/admin/escrows/{id}/ledger:
 *   get:
 *     tags: [Admin]
 *     summary: On-chain transactions and events of one escrow
 *     description: >
 *       Admin-only. Every on-chain event correlated with the escrow (from the event
 *       correlation layer and EventLog), oldest ledger first, with ledger sequence,
 *       transaction hash, event type, confirmation count and timestamps, plus the
 *       escrow's own fund/release/refund transactions. Paginated over events.
 *       Each access is audit-logged.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 *     responses:
 *       200:
 *         description: The escrow's ledger, possibly with no events yet
 *       400:
 *         description: Invalid escrow id or pagination parameters
 *       403:
 *         description: Caller is not an admin
 *       404:
 *         description: Escrow not found
 */
router.get(
  '/:id/ledger',
  buildQueryOptions({
    sortableFields: ['ledgerSequence'],
    filterableFields: {},
    defaultSort: { ledgerSequence: 1 },
    defaultLimit: 20,
    maxLimit: 100,
  }),
  getEscrowLedger,
);

export default router;
