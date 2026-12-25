import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { attestationKeyService } from '../services/attestationKeyService';
import { sendSuccess } from '../utils/responseWrapper';

export async function rotateAttestationKey(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await attestationKeyService.rotate(String(req.body.secret ?? ''));
    sendSuccess(res, result, 'Attestation signing key rotated successfully', StatusCodes.CREATED);
  } catch (error) {
    next(error);
  }
}
