import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import type { IUser } from '../interfaces/IUser';
import {
  escrowReconciliationService,
  RECONCILIATION_OUTCOMES,
  ReconciliationStoredOutcome,
} from '../services/escrowReconciliationService';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';

const requireAdmin = (req: Request): IUser => {
  const adminUser = (req as Request & { user?: IUser }).user;
  if (!adminUser) {
    throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);
  }
  return adminUser;
};

/** Parse an optional positive integer query parameter. */
const parseOptionalPositiveInt = (raw: unknown, field: string): number | undefined => {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new AppError(`"${field}" must be a positive integer.`, StatusCodes.BAD_REQUEST);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new AppError(`"${field}" must be a positive integer.`, StatusCodes.BAD_REQUEST);
  }
  return value;
};

// ─── GET /api/v1/admin/escrows/reconciliation ──────────────────────────────────

/**
 * List persisted reconciliation outcomes (repaired, mismatch, error) from the
 * audit log, newest first. Supports optional `outcome`, `escrowId`, `page` and
 * `limit` query parameters.
 */
export const listReconciliationOutcomes = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const rawOutcome = req.query.outcome;
    let outcome: ReconciliationStoredOutcome | undefined;
    if (rawOutcome !== undefined && rawOutcome !== '') {
      if (
        typeof rawOutcome !== 'string' ||
        !RECONCILIATION_OUTCOMES.includes(rawOutcome as ReconciliationStoredOutcome)
      ) {
        throw new AppError(
          `"outcome" must be one of: ${RECONCILIATION_OUTCOMES.join(', ')}.`,
          StatusCodes.BAD_REQUEST,
        );
      }
      outcome = rawOutcome as ReconciliationStoredOutcome;
    }

    const rawEscrowId = req.query.escrowId;
    let escrowId: string | undefined;
    if (rawEscrowId !== undefined && rawEscrowId !== '') {
      if (typeof rawEscrowId !== 'string') {
        throw new AppError('"escrowId" must be a single escrow id.', StatusCodes.BAD_REQUEST);
      }
      escrowId = rawEscrowId;
    }

    const page = parseOptionalPositiveInt(req.query.page, 'page');
    const limit = parseOptionalPositiveInt(req.query.limit, 'limit');

    const result = await escrowReconciliationService.listOutcomes({
      outcome,
      escrowId,
      page,
      limit,
    });

    sendSuccess(res, result, 'Reconciliation outcomes retrieved successfully', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
};

// ─── POST /api/v1/admin/escrows/reconciliation/run ─────────────────────────────

interface RunReconciliationBody {
  escrowId?: unknown;
}

/**
 * Trigger reconciliation on demand. With `{ escrowId }` reconciles that single
 * escrow; otherwise runs a full sweep of active escrows. Actor is the admin.
 */
export const runReconciliation = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const adminUser = requireAdmin(req);
    const actorId = adminUser._id.toString();
    const body = (req.body ?? {}) as RunReconciliationBody;
    const rawEscrowId = body.escrowId;

    if (rawEscrowId !== undefined) {
      if (typeof rawEscrowId !== 'string' || rawEscrowId.trim().length === 0) {
        throw new AppError('"escrowId" must be a non-empty string.', StatusCodes.BAD_REQUEST);
      }
      const result = await escrowReconciliationService.reconcileEscrow(rawEscrowId.trim(), {
        actorId,
      });
      sendSuccess(res, { result }, 'Escrow reconciliation completed successfully.', StatusCodes.OK);
      return;
    }

    const result = await escrowReconciliationService.reconcileAll({ actorId });
    sendSuccess(res, result, 'Escrow reconciliation sweep completed successfully.', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
};
