import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus } from '../models/Delivery';
import auditService from '../services/auditService';
import { hashQrToken } from '../utils/qrToken';
import { verifyHandoffScan } from '../services/handoffVerificationService';
import AppError from '../utils/AppError';
import { sendError, sendSuccess } from '../utils/responseWrapper';
import { sendSuccess } from '../utils/responseWrapper';
import handoffService from '../services/handoffService';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';

/**
 * Handoff (QR) token lifecycle endpoints (#376) + backend-orchestrated
 * on-chain completion trigger (#373). State-machine enforcement lives in
 * handoffTokenService; completion submission in deliveryProofService.
 * Main's handoffService notifications (socket/notification/webhook) are
 * emitted around the lifecycle verification — notification-only, since
 * handoffTokenService already audit-logs every scan attempt.
 */

function scanContext(req: Request): HandoffScanContext {
  const user = (req as Request & { user?: IUser }).user;
  return {
    device: String(req.headers['user-agent'] ?? '').slice(0, 512),
    ip: req.ip?.slice(0, 64),
    actorId: user?._id ? String(user._id) : undefined,
  };
}

/**
 * POST /api/v1/deliveries/:id/handoff/verify
 *
 * Enforces the QR expiry policy (issue #380): the signed token must be
 * unexpired, must be the delivery's current token (a regenerated token
 * invalidates every prior one), and must not have been used before. The
 * claim is a single atomic update in handoffService (main's extraction,
 * which also audits and notifies), so concurrent scans — and a scan racing
 * a regeneration — produce exactly one winner.
 */
export async function verifyHandoffQr(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const deliveryId = req.params.id;
  const device = String(req.headers['user-agent'] ?? '').slice(0, 512);
  const ip = req.ip?.slice(0, 64);
  const user = (req as Request & { user?: { id?: string; _id?: unknown; userId?: string } }).user;
  const actorId = user?.id ?? user?.userId ?? (user?._id ? String(user._id) : undefined);

  try {
    // Token validity plus the on-chain delivery state of the token's contract.
    const verification = await verifyHandoffScan({ token, deliveryId });

    if (verification.outcome !== 'verified') {
      outcome = verification.reason === 'token_expired' ? 'expired' : 'invalid';
      await auditService.recordHandoffScan({
        deliveryId,
        token: hashQrToken(token),
        outcome,
        device,
        ip,
      });
      await auditService.flushHandoffScans();
      const status =
        verification.outcome === 'mismatch' ? StatusCodes.CONFLICT : StatusCodes.BAD_REQUEST;
      sendError(
        res,
        verification.reason ?? 'Handoff verification failed',
        status,
        `Handoff ${verification.outcome}`,
      );
      return;
    }

    const delivery = await Delivery.findOneAndUpdate(
      {
        _id: deliveryId,
        status: DeliveryStatus.IN_PROGRESS,
        handoffTokenHash: hashQrToken(token),
        handoffTokenExpiresAt: { $gt: new Date() },
        handoffTokenUsedAt: { $exists: false },
      },
      { $set: { handoffTokenUsedAt: new Date() } },
      { new: true },
    ).lean();

    if (!delivery) {
      outcome = 'reused';
      await auditService.recordHandoffScan({ deliveryId, token: hashQrToken(token), outcome, device, ip });
      await auditService.flushHandoffScans();
      throw new AppError('QR token is expired or already used', StatusCodes.CONFLICT);
    }

    await auditService.recordHandoffScan({ deliveryId, token: hashQrToken(token), outcome: 'verified', device, ip });
    await auditService.flushHandoffScans();
    sendSuccess(
      res,
      {
        verified: true,
        deliveryId,
        outcome: verification.outcome,
        tokenVersion: verification.tokenVersion,
        contractAddress: verification.contractAddress ?? null,
        network: verification.network ?? null,
        contractChecked: verification.contractChecked,
        note: verification.reason ?? null,
      },
      'Handoff verified',
      StatusCodes.OK,
    );
    const result = await handoffService.verifyHandoff({
      deliveryId,
      token,
      context: scanContext(req),
    });
    // #373: submit on-chain completion now handoff is verified. Failure
    // never undoes verification — service retries/DLQs, delivery stays
    // in_progress until on-chain success. Outcome reported, not thrown.
    let proofReference: string | undefined;
    let verificationReference: string | undefined;
    try {
      const refs = await handoffService.notifyHandoffVerified(result.deliveryId);
      proofReference = refs?.proofReference;
      verificationReference = refs?.verificationReference;
    } catch (error) {
      logger.error(
        `[Handoff] Verified notification failed — delivery=${result.deliveryId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let onChainCompletion: { outcome: string; transactionHash?: string } = { outcome: 'dlq' };
    try {
      const completion = await deliveryProofService.submitOnChainCompletion(result.deliveryId);
      onChainCompletion = {
        outcome: completion.outcome,
        ...(completion.transactionHash ? { transactionHash: completion.transactionHash } : {}),
      };
    } catch (error) {
      logger.error(
        `[Handoff] On-chain completion trigger failed — delivery=${result.deliveryId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    sendSuccess(
      res,
      {
        verified: result.verified,
        deliveryId: result.deliveryId,
        state: result.state,
        verifiedAt: result.verifiedAt,
        expiresAt: result.expiresAt,
        proofReference,
        verificationReference,
        onChainCompletion,
      },
      'Handoff verified',
      StatusCodes.OK,
    );
  } catch (error) {
    // Align the HTTP contract with main's handoff verification (its
    // qrReplay e2e pins these statuses/messages); the #376 lifecycle
    // service keeps its precise internal outcomes (410 expired, revoked).
    let mapped = error;
    if (error instanceof AppError) {
      if (error.message === 'QR token has already been used') {
        mapped = new AppError('QR token is expired or already used', StatusCodes.CONFLICT);
      } else if (error.message === 'QR token has expired') {
        mapped = new AppError('QR token has expired', StatusCodes.BAD_REQUEST);
      } else if (error.message === 'Invalid QR token') {
        mapped = new AppError('QR token is invalid', StatusCodes.BAD_REQUEST);
      }
    }
    try {
      await handoffService.notifyHandoffFailed(
        req.params.id,
        mapped instanceof Error ? mapped.message : 'QR token is invalid',
      );
    } catch {
      // Notification failures must never replace the verification outcome.
    }
    next(mapped);
  }
}

/** GET /api/v1/deliveries/:id/handoff/status */
export async function getHandoffStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const status = await handoffTokenService.getStatus(req.params.id);
    sendSuccess(res, status, 'Handoff token status retrieved', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}

/** POST /api/v1/deliveries/:id/handoff/revoke */
export async function revokeHandoffToken(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const status = await handoffTokenService.revokeCurrentToken(req.params.id, reason);
    sendSuccess(res, status, 'Handoff token revoked', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}

/** GET /api/v1/handoff/deliveries/:id/status — upstream RBAC/proof status (#544). */
export async function getDeliveryHandoffStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const deliveryId = req.params.id;
  const user = (req as Request & { user?: { _id?: unknown; role?: string } }).user;
  const userId = user?._id != null ? String(user._id) : '';
  const role = typeof user?.role === 'string' ? user.role : '';

  try {
    const result = await handoffService.getHandoffStatus(deliveryId, { userId, role });
    if (result.httpStatus === StatusCodes.CONFLICT) {
      res.status(StatusCodes.CONFLICT).json({
        success: false,
        data: result.data,
        error: result.reason ?? 'Handoff token is unverified or lapsed',
        message: result.reason ?? 'Handoff token is unverified or lapsed',
      });
      return;
    }

    sendSuccess(res, result.data, 'Handoff status retrieved', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}
