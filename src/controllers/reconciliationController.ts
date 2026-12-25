import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import type { IUser } from '../interfaces/IUser';
import { buildPaginationMeta, resolveQueryOptions } from '../middlewares/queryMiddleware';
import { reconciliationService } from '../services/reconciliationService';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';
import type {
  ListReconciliationRecordsQuery,
  RunReconciliationBody,
} from '../validators/reconciliationValidator';

const requireAdmin = (req: Request): IUser => {
  const adminUser = (req as Request & { user?: IUser }).user;
  if (!adminUser) {
    throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);
  }
  return adminUser;
};

/**
 * Controller for Soroban contract-state reconciliation endpoints.
 * Strictly delegates to {@link reconciliationService}.
 */
export class ReconciliationController {
  /**
   * POST /api/v1/admin/reconciliation/run
   * Trigger on-demand reconciliation for a single escrow or all contract-backed escrows.
   */
  async run(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const adminUser = requireAdmin(req);
      const body = (req.body ?? {}) as RunReconciliationBody;
      const actorId = adminUser._id.toString();

      if (body.escrowId) {
        const record = await reconciliationService.reconcileEscrow(body.escrowId, {
          dryRun: body.dryRun,
          actorId,
        });
        sendSuccess(
          res,
          { record },
          'Escrow reconciliation completed successfully',
          StatusCodes.OK,
        );
        return;
      }

      const result = await reconciliationService.reconcileAll({
        dryRun: body.dryRun,
        limit: body.limit,
        statuses: body.statuses,
        actorId,
      });

      sendSuccess(res, result, 'Reconciliation sweep completed successfully', StatusCodes.OK);
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/v1/admin/reconciliation/records
   * Retrieve paginated reconciliation records persisted in MongoDB.
   */
  async listRecords(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      requireAdmin(req);
      const { page, limit, sort } = resolveQueryOptions(req);
      const query = req.query as unknown as ListReconciliationRecordsQuery;

      const result = await reconciliationService.listRecords(
        {
          outcome: query.outcome,
          driftType: query.driftType,
          escrowId: query.escrowId,
          deliveryId: query.deliveryId,
          contractId: query.contractId,
        },
        query.page ?? page,
        query.limit ?? limit,
        sort,
      );

      sendSuccess(
        res,
        {
          records: result.data,
          meta: buildPaginationMeta(result.total, result.page, result.limit),
        },
        'Reconciliation records retrieved successfully',
        StatusCodes.OK,
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/v1/admin/reconciliation/records/:id
   * Retrieve a single reconciliation record by id from MongoDB.
   */
  async getRecord(req: Request<{ id: string }>, res: Response, next: NextFunction): Promise<void> {
    try {
      requireAdmin(req);
      const record = await reconciliationService.getRecordById(req.params.id);
      sendSuccess(res, { record }, 'Reconciliation record retrieved successfully', StatusCodes.OK);
    } catch (error) {
      next(error);
    }
  }
}

export const reconciliationController = new ReconciliationController();
export default reconciliationController;
