import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import { escrowLedgerService } from '../services/escrowLedger.service';
import { resolveQueryOptions } from '../middlewares/queryMiddleware';
import type { IUser } from '../interfaces/IUser';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';

const requireAdmin = (req: Request): IUser => {
  const adminUser = (req as Request & { user?: IUser }).user;
  if (!adminUser) {
    throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);
  }
  return adminUser;
};

// ─── GET /api/v1/admin/escrows/:id/ledger ──────────────────────────────────────

/**
 * Lists every on-chain transaction and event tied to one escrow, with ledger sequence,
 * transaction hash, event type, confirmations and timestamps. Paginated over events; the escrow's
 * own fund/release/refund transactions are returned in full. Each access is audit-logged.
 */
export const getEscrowLedger = async (
  req: Request<{ id: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const adminUser = requireAdmin(req as unknown as Request);
    const { page, limit } = resolveQueryOptions(req as unknown as Request);

    const ledger = await escrowLedgerService.getEscrowLedger({
      escrowId: req.params.id,
      adminId: adminUser._id.toString(),
      page,
      limit,
    });

    sendSuccess(res, ledger, 'Escrow ledger retrieved successfully', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
};
