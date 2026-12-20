import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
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
