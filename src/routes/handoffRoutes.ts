import { Router } from 'express';
import authenticate from '../middleware/authenticate';
import { getDeliveryHandoffStatus } from '../controllers/handoffController';

const router = Router();

router.get('/deliveries/:id/status', authenticate, getDeliveryHandoffStatus);

export default router;
