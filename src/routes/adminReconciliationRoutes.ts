import { Router } from 'express';
import { reconciliationController } from '../controllers/reconciliationController';
import { UserRole } from '../interfaces/IUser';
import authenticate from '../middleware/authenticate';
import requireRole from '../middleware/requireRole';
import validate from '../middleware/validate';
import { buildQueryOptions } from '../middlewares/queryMiddleware';
import {
  listReconciliationRecordsQuerySchema,
  reconciliationRecordParamsSchema,
  runReconciliationBodySchema,
} from '../validators/reconciliationValidator';

/** Admin contract-state reconciliation API. Mounted at /api/v1/admin/reconciliation. */
const router = Router();

router.use(authenticate);
router.use(requireRole(UserRole.ADMIN));

router.post(
  '/run',
  validate({ body: runReconciliationBodySchema }),
  reconciliationController.run.bind(reconciliationController),
);

router.get(
  '/records',
  validate({ query: listReconciliationRecordsQuerySchema }),
  buildQueryOptions({
    sortableFields: ['checkedAt', 'repairedAt', 'createdAt', 'outcome', 'driftType'],
    filterableFields: {},
    defaultSort: { checkedAt: -1 },
    defaultLimit: 20,
    maxLimit: 100,
  }),
  reconciliationController.listRecords.bind(reconciliationController),
);

router.get(
  '/records/:id',
  validate({ params: reconciliationRecordParamsSchema }),
  reconciliationController.getRecord.bind(reconciliationController),
);

export default router;
