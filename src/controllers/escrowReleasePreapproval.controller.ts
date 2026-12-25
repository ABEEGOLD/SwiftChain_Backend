import type { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status-codes';
import type { IUser } from '../interfaces/IUser';
import {
  escrowReleasePreapprovalService,
  type EscrowReleasePreapprovalService,
} from '../services/escrowReleasePreapprovalService';
import { sendSuccess } from '../utils/responseWrapper';
import type { RedeemPreapprovalBody } from '../validators/escrowReleasePreapprovalValidator';

/**
 * HTTP boundary for QR-handoff-triggered release pre-approvals (#352).
 *
 * Reads the validated request, delegates to the service, and shapes the
 * response. It holds no business logic and never touches a model.
 */
export class EscrowReleasePreapprovalController {
  constructor(
    private readonly service: EscrowReleasePreapprovalService = escrowReleasePreapprovalService,
  ) {}

  /** `POST /api/v1/escrow/:escrowId/release/preapprove` */
  async issue(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const preapproval = await this.service.issue(req.params.escrowId);
      sendSuccess(res, preapproval, 'Release pre-approval issued successfully', httpStatus.CREATED);
    } catch (error) {
      next(error);
    }
  }

  /** `POST /api/v1/escrow/release/redeem` */
  async redeem(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = req.body as RedeemPreapprovalBody;
      const user = (req as Request & { user?: IUser }).user;

      const result = await this.service.redeem({
        token: body.token,
        transactionHash: body.transactionHash,
        ledger: body.ledger,
        redeemedBy: user ? String(user._id) : undefined,
      });

      sendSuccess(
        res,
        result,
        'Release pre-approval redeemed and escrow released successfully',
        httpStatus.OK,
      );
    } catch (error) {
      next(error);
    }
  }
}

export const escrowReleasePreapprovalController = new EscrowReleasePreapprovalController();
