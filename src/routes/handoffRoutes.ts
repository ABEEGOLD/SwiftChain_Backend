import { Router } from 'express';
import authenticate from '../middleware/authenticate';
import { getDeliveryHandoffStatus } from '../controllers/handoffController';

const router = Router();

/**
 * @openapi
 * /v1/handoff/deliveries/{id}/status:
 *   get:
 *     tags: [Deliveries]
 *     summary: Get handoff RBAC/proof status for a delivery
 *     description: |
 *       Returns the handoff verification/proof status for the delivery,
 *       gated by the caller's role and relationship to the delivery.
 *       Responds 409 when the handoff token is unverified or lapsed.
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
 *         description: Handoff status retrieved
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       409:
 *         description: Handoff token is unverified or lapsed
 */
router.get('/deliveries/:id/status', authenticate, getDeliveryHandoffStatus);

export default router;
