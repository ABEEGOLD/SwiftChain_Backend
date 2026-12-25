import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import { dlqService } from '../services/dlqService';
import { sendSuccess } from '../utils/responseWrapper';
import { IUser } from '../interfaces/IUser';
import { DlqStatus } from '../models/DlqEntry';

export class DlqController {
  /**
   * GET /api/v1/dlq
   * List DLQ entries
   */
  public async getDlqEntries(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const page = parseInt(req.query.page as string, 10) || 1;
      const limit = parseInt(req.query.limit as string, 10) || 10;

      const { data, total } = await dlqService.listEntries(page, limit, {
        status: Object.values(DlqStatus).includes(req.query.status as DlqStatus)
          ? (req.query.status as DlqStatus)
          : undefined,
        topic: typeof req.query.topic === 'string' ? req.query.topic : undefined,
        ledger: req.query.ledger ? Number(req.query.ledger) : undefined,
      });

      const totalPages = Math.ceil(total / limit);

      // Construct a response matching the existing patterns
      sendSuccess(
        res,
        { entries: data, pagination: { total, page, limit, totalPages } },
        'DLQ entries retrieved successfully',
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/v1/dlq/:id/retry
   * Retry a specific DLQ entry
   */
  public async retryDlqEntry(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const user = (req as Request & { user?: IUser }).user;
      const result = await dlqService.retryEntry(id, user?._id ? String(user._id) : null);

      sendSuccess(res, result, 'DLQ entry retried successfully', StatusCodes.OK);
    } catch (error) {
      next(error);
    }
  }

  public async retryMany(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
      const user = (req as Request & { user?: IUser }).user;
      const results = await dlqService.retryMany(ids, user?._id ? String(user._id) : null);
      sendSuccess(res, { results }, 'DLQ entries re-queued successfully', StatusCodes.OK);
    } catch (error) {
      next(error);
    }
  }

  public async deleteMany(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
      const deleted = await dlqService.deleteEntries(ids);
      sendSuccess(res, { deleted }, 'DLQ entries deleted successfully', StatusCodes.OK);
    } catch (error) {
      next(error);
    }
  }
}

export const dlqController = new DlqController();
