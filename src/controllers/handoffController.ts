import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';
import { driverHandoffService } from '../services/driverHandoffService';
import handoffService from '../services/handoffService';
import type { IUser } from '../interfaces/IUser';

function currentUser(req: Request): IUser {
  const user = (req as Request & { user?: IUser }).user;
  if (!user) {
    throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);
  }
  return user;
}

/**
 * POST /api/v1/deliveries/:id/handoff/confirm
 *
 * The assigned driver confirms the handoff with the validated location and
 * capture timestamp. Stored with the delivery/proof record and bound into
 * the completion attestation (see driverHandoffService).
 */
export async function confirmDriverHandoff(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const user = currentUser(req);
    const { delivery, ...view } = await driverHandoffService.captureHandoffConfirmation({
      deliveryId: req.params.id,
      driverId: user._id.toString(),
      role: user.role,
      latitude: req.body?.latitude,
      longitude: req.body?.longitude,
      accuracyMeters: req.body?.accuracyMeters,
      capturedAt: req.body?.capturedAt,
    });
    sendSuccess(
      res,
      { deliveryId: String(delivery._id), ...view },
      'Handoff confirmed',
      StatusCodes.CREATED,
    );
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/deliveries/:id/handoff/confirmation
 *
 * Participants (and admins) read the handoff confirmation, completion
 * payload and attestation hash. `onChain.status` stays 'not_submitted'
 * until a real on-chain submission exists.
 */
export async function getDriverHandoffConfirmation(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const user = currentUser(req);
    const view = await driverHandoffService.getHandoffConfirmation(req.params.id, {
      id: user._id.toString(),
      role: user.role,
    });
    sendSuccess(res, view, 'Handoff confirmation retrieved successfully', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}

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
    // Main's handoffService owns verification/audit/notifications; the
    // #377 one-time nonce claim is integrated into verifyHandoff so a
    // replayed/revoked token is rejected before the delivery is marked used.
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

export async function getHandoffStatus(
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
