import { Router } from 'express';
import authenticate from '../middleware/authenticate';
import { getHandoffStatus } from '../controllers/handoffController';

const router = Router();

router.get('/deliveries/:id/status', authenticate, getHandoffStatus);

export default router;
