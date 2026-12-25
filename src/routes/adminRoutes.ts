import { Router } from 'express';
import authenticate from '../middleware/authenticate';
import requireRole from '../middleware/requireRole';
import { suspendUser, getDisputes } from '../controllers/adminController';
import { getDashboardMetrics } from '../controllers/dashboardController';
import { dlqController } from '../controllers/dlqController';
import eventLogController from '../controllers/eventLogController';
import { UserRole } from '../interfaces/IUser';
import { listEscrowDriftAlerts } from '../controllers/escrowReconciliationController';
import { buildQueryOptions } from '../middlewares/queryMiddleware';
import { QueryFeatureConfig } from '../types/query';
import { searchAdminDrivers } from '../controllers/adminDriverSearchController';
import { listVerificationAudit } from '../controllers/auditController';
import validate from '../middleware/validate';
import { verificationAuditQuerySchema } from '../validators/verificationAuditValidator';
import { getAdminProofMetrics } from '../controllers/metricsController';

const router = Router();

const adminDriverQueryConfig: QueryFeatureConfig = {
  sortableFields: [
    'createdAt',
    'updatedAt',
    'reputationPoints',
    'rating',
    'totalDeliveries',
    'completedDeliveries',
    'tier',
  ],
  filterableFields: {
    tier: 'string',
    minVehicleCapacity: 'number',
    minReputation: 'number',
    maxReputation: 'number',
    availability: 'string',
    minCompletedDeliveries: 'number',
    maxCompletedDeliveries: 'number',
    minTotalDeliveries: 'number',
    maxTotalDeliveries: 'number',
  },
  defaultSort: { createdAt: -1 },
  defaultLimit: 20,
  maxLimit: 100,
};

// All admin routes require a valid JWT AND the admin role
router.use(authenticate);
router.use(requireRole(UserRole.ADMIN));
router.get('/escrow-drift-alerts', listEscrowDriftAlerts);

/**
 * @openapi
 * /v1/admin/drivers:
 *   get:
 *     tags: [Admin]
 *     summary: Search and filter drivers
 *     description: >
 *       Admin-only paginated search over driver profiles and public user fields.
 *       Password hashes are never returned.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string, maxLength: 100 }
 *         description: Case-insensitive search across first name, last name, combined full name, and email.
 *       - in: query
 *         name: tier
 *         schema: { type: string, enum: [bronze, silver, gold, platinum] }
 *       - in: query
 *         name: minVehicleCapacity
 *         schema: { type: number, minimum: 0 }
 *       - in: query
 *         name: minReputation
 *         schema: { type: number, minimum: 0 }
 *       - in: query
 *         name: maxReputation
 *         schema: { type: number, minimum: 0 }
 *       - in: query
 *         name: availability
 *         schema: { type: string, enum: [available, unavailable, online, offline, on_delivery] }
 *       - in: query
 *         name: minCompletedDeliveries
 *         schema: { type: integer, minimum: 0 }
 *       - in: query
 *         name: maxCompletedDeliveries
 *         schema: { type: integer, minimum: 0 }
 *       - in: query
 *         name: minTotalDeliveries
 *         schema: { type: integer, minimum: 0 }
 *       - in: query
 *         name: maxTotalDeliveries
 *         schema: { type: integer, minimum: 0 }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
 *       - in: query
 *         name: sort
 *         schema: { type: string, example: -reputationPoints,createdAt }
 *     responses:
 *       200:
 *         description: Paginated driver results with safe flattened DTOs.
 *       400:
 *         description: Invalid query parameters.
 *       401:
 *         description: Authentication required.
 *       403:
 *         description: Admin role required.
 */
router.get('/drivers', buildQueryOptions(adminDriverQueryConfig), searchAdminDrivers);

/**
 * @openapi
 * /v1/admin/proof-metrics:
 *   get:
 *     tags: [Admin]
 *     summary: Retrieve handoff proof-verification health metrics
 *     description: >
 *       Admin-only. Summarizes handoff verification success rates, failure reasons,
 *       and expiry patterns over a configurable time interval.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: interval
 *         schema: { type: string, enum: [1h, 24h, 7d, 30d], default: 24h }
 *     responses:
 *       200:
 *         description: Proof verification metrics summary
 *       400:
 *         description: Invalid interval parameter
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin role required
 */
router.get('/proof-metrics', getAdminProofMetrics);

/**
 * @openapi
 * /v1/admin/dashboard:
 *   get:
 *     tags: [Admin]
 *     summary: Retrieve real-time admin dashboard system metrics
 *     description: >
 *       Admin-only. Aggregates active deliveries, online drivers, total escrow volume,
 *       and Soroban RPC status. Results are cached in Redis to minimize database load.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: refresh
 *         schema:
 *           type: boolean
 *         description: Set to true to bypass cache and force fresh aggregation
 *     responses:
 *       200:
 *         description: Successfully retrieved system metrics
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 message:
 *                   type: string
 *                   example: Admin dashboard metrics retrieved successfully
 *                 data:
 *                   type: object
 *                   properties:
 *                     activeDeliveries:
 *                       type: object
 *                       properties:
 *                         total:
 *                           type: integer
 *                         byStatus:
 *                           type: object
 *                     onlineDrivers:
 *                       type: object
 *                       properties:
 *                         totalActiveDrivers:
 *                           type: integer
 *                         recentlyActiveDrivers:
 *                           type: integer
 *                     escrow:
 *                       type: object
 *                       properties:
 *                         totalVolume:
 *                           type: number
 *                         lockedVolume:
 *                           type: number
 *                         releasedVolume:
 *                           type: number
 *                         refundedVolume:
 *                           type: number
 *                         activeCount:
 *                           type: integer
 *                         totalCount:
 *                           type: integer
 *                     metadata:
 *                       type: object
 *                       properties:
 *                         timestamp:
 *                           type: string
 *                         cached:
 *                           type: boolean
 *                         cacheTtlSeconds:
 *                           type: integer
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         description: Requester is not an admin
 */
router.get('/dashboard', getDashboardMetrics);

/**
 * @openapi
 * /v1/admin/disputes:
 *   get:
 *     tags: [Admin]
 *     summary: Fetch active or filtered disputes for admin dashboard
 *     description: >
 *       Admin-only. Returns a paginated list of delivery disputes.
 *       Defaults to active disputes (`open` and `under_review`) when status query parameter is omitted.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number for pagination
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *         description: Items per page (max 100)
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [open, under_review, resolved, rejected, active, all]
 *         description: Filter disputes by status. Defaults to active disputes if omitted.
 *     responses:
 *       200:
 *         description: Successfully retrieved disputes
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Dispute'
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     total:
 *                       type: integer
 *                     page:
 *                       type: integer
 *                     limit:
 *                       type: integer
 *                     totalPages:
 *                       type: integer
 *       400:
 *         description: Invalid query parameters or unsupported status filter
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         description: Requester is not an admin
 */
router.get('/disputes', getDisputes);

/**
 * @openapi
 * /v1/admin/users/{id}/suspend:
 *   put:
 *     tags: [Admin]
 *     summary: Suspend or ban a user or driver account
 *     description: >
 *       Admin-only. An admin cannot suspend themselves or another admin.
 *       Set `ban: true` to permanently ban instead of temporarily suspend.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/SuspendUserRequest'
 *     responses:
 *       200:
 *         description: User suspended or banned
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 message:
 *                   type: string
 *                   example: User has been suspended successfully.
 *                 data:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *       400:
 *         description: Missing or invalid reason
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         description: Requester is not an admin, is suspended, or is targeting another admin
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       409:
 *         description: User already in the requested status
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       422:
 *         description: Admin attempted to suspend their own account
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.put('/users/:id/suspend', suspendUser);

/**
 * @openapi
 * /v1/admin/dlq:
 *   get:
 *     tags: [Admin]
 *     summary: Fetch Dead Letter Queue (DLQ) entries
 *     description: Admin-only. Returns a paginated list of failed transaction DLQ entries.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Successfully retrieved DLQ entries
 */
router.get('/dlq', dlqController.getDlqEntries);

/**
 * @openapi
 * /v1/admin/dlq/{id}/retry:
 *   post:
 *     tags: [Admin]
 *     summary: Retry a specific DLQ entry
 *     description: Admin-only. Retries a previously failed transaction.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Successfully retried the DLQ entry
 */
router.post('/dlq/:id/retry', dlqController.retryDlqEntry);
router.post('/dlq/requeue/bulk', dlqController.retryMany);
router.delete('/dlq', dlqController.deleteMany);

/**
 * @openapi
 * /v1/admin/eventlog/failed:
 *   get:
 *     tags: [Admin]
 *     summary: List failed indexer events with their retry state
 *     description: >
 *       Admin-only. Returns EventLog entries in the `failed` status, newest failure
 *       first, including `retries`, `lastError`, `nextRetryAt` and `deadLetteredAt`.
 *       Entries with `deadLetteredAt` set have exhausted their retries and were sent
 *       to the DLQ; the retry job no longer picks them up.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *         description: Items per page (max 100)
 *     responses:
 *       200:
 *         description: Failed events retrieved
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         description: Requester is not an admin
 */
router.get('/eventlog/failed', eventLogController.getFailedEvents.bind(eventLogController));

/**
 * @openapi
 * /v1/admin/eventlog/{id}/retry:
 *   post:
 *     tags: [Admin]
 *     summary: Retry a failed indexer event now
 *     description: >
 *       Admin-only and audit-logged. Re-runs the event through the event poller's
 *       dispatch path, ignoring its backoff window. `outcome` is `processed` on
 *       success, `scheduled` when it failed with attempts left, or `dead_lettered`
 *       when retries are exhausted and the event was escalated to the DLQ.
 *       Dead-lettered entries can be retried here as well.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Retry attempted; see `outcome`
 *       400:
 *         description: Invalid event log id
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         description: Requester is not an admin
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       409:
 *         description: Entry is not failed, or is already being retried
 *       503:
 *         description: No escrow contract is configured to replay against
 */
router.post('/eventlog/:id/retry', eventLogController.retryFailedEvent.bind(eventLogController));

// Admin explorer correlation APIs (#334)
router.get(
  '/explorer/transactions/:hash',
  eventLogController.getCorrelationsByTx.bind(eventLogController),
);
router.get(
  '/explorer/ledgers',
  eventLogController.getCorrelationsByLedgerRange.bind(eventLogController),
);
router.get(
  '/explorer/entities/:entityType/:entityId',
  eventLogController.getEventsForEntity.bind(eventLogController),
);

// Verification audit trail (who verified which proof, and when).
router.get(
  '/verification-audit',
  validate({ query: verificationAuditQuerySchema }),
  listVerificationAudit,
);

export default router;
