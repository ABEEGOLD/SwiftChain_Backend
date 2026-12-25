import { Router } from 'express';
import authenticate from '../middleware/authenticate';
import { getDeliveryHandoffStatus } from '../controllers/handoffController';

const router = Router();

/**
 * @openapi
 * /v1/handoff/deliveries/{id}/status:
 *   get:
 *     tags: [Deliveries]
 *     summary: Retrieve QR handoff verification status for a delivery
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
 *         description: Handoff verification status retrieved
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/deliveries/:id/status', authenticate, getHandoffStatus);

export default router;
