import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { escrowProofService } from '../services/escrowProofService';
import { escrowVerificationService } from '../services/escrowVerificationService';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';

type RequestWithUser = Request & {
  user?: { _id?: unknown; id?: unknown; role?: unknown };
};

export async function createEscrowPublicProofLink(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const user = (req as RequestWithUser).user;
    const id = user?._id ?? user?.id;
    if (!id) throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);

    const verification = await escrowVerificationService.getByEscrowId(req.params.escrowId, {
      id: String(id),
      role: String(user?.role ?? ''),
    });
    const link = await escrowProofService.createPublicLink(req.params.escrowId, verification);
    sendSuccess(res, link, 'Public escrow proof link created successfully', StatusCodes.CREATED);
  } catch (error) {
    next(error);
  }
}

export async function getPublicEscrowProof(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const proof = await escrowProofService.getPublicProof(req.params.token);
    sendSuccess(res, proof, 'Public escrow proof retrieved successfully', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}

export async function listEscrowsByVerificationSchema(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const schemaVersion =
      typeof req.query.schemaVersion === 'string' ? req.query.schemaVersion.trim() : undefined;
    const escrows = await escrowVerificationService.listBySchemaVersion(schemaVersion);
    sendSuccess(
      res,
      { escrows, filter: schemaVersion ? { schemaVersion } : { needsReverify: true } },
      'Escrow verification schema records retrieved successfully',
      StatusCodes.OK,
    );
  } catch (error) {
    next(error);
  }
}
