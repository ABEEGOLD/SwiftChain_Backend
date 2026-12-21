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

export async function verifyHandoffQr(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const deliveryId = req.params.id;
  const device = String(req.headers['user-agent'] ?? '').slice(0, 512);
  const ip = req.ip?.slice(0, 64);
  const actorId =
    (req as Request & { user?: { _id?: unknown } }).user?._id != null
      ? String((req as Request & { user?: { _id?: unknown } }).user?._id)
      : undefined;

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
      device,
      ip,
      actorId,
    });
    sendSuccess(res, result, 'Handoff verified', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}
