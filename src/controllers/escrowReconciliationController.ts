import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { escrowReconciliationService } from '../services/escrowReconciliationService';
import { sendSuccess } from '../utils/responseWrapper';

export async function listEscrowDriftAlerts(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const requested = Number(req.query.limit ?? 100);
    const alerts = await escrowReconciliationService.listOpen(
      Math.min(100, Math.max(1, Number.isFinite(requested) ? requested : 100)),
    );
    sendSuccess(res, { alerts }, 'Open escrow drift alerts retrieved', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}
