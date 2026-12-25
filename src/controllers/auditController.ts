import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import auditService from '../services/auditService';
import { sendSuccess } from '../utils/responseWrapper';
import type { VerificationAuditQuery as ValidatedVerificationAuditQuery } from '../validators/verificationAuditValidator';

export async function listHandoffAudit(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 20);
    const outcome =
      typeof req.query.outcome === 'string'
        ? (req.query.outcome as 'verified' | 'invalid' | 'expired' | 'reused' | 'revoked')
        : undefined;
    const deliveryId = typeof req.query.deliveryId === 'string' ? req.query.deliveryId : undefined;
    const ip = typeof req.query.ip === 'string' ? req.query.ip : undefined;

    const result = await auditService.listHandoffScans({ page, limit, outcome, deliveryId });
    const repeatedFailures = deliveryId
      ? await auditService.countRepeatedFailures(deliveryId, ip)
      : 0;

    sendSuccess(
      res,
      { ...result, repeatedFailures },
      'Handoff audit records retrieved',
      StatusCodes.OK,
    );
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/admin/verification-audit
 *
 * Admin-only, filtered, paginated query over verification request, proof view,
 * and proof export audit entries.
 */
export async function listVerificationAudit(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = req.query as unknown as ValidatedVerificationAuditQuery;
    const result = await auditService.listVerificationEvents({
      page: query.page,
      limit: query.limit,
      action: query.action,
      outcome: query.outcome,
      escrowId: query.escrowId,
      actorId: query.actorId,
      public: query.public,
      ip: query.ip,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
    });

    sendSuccess(res, result, 'Verification audit records retrieved', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}
