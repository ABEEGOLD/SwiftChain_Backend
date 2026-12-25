import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import env from '../config/env';
import { escrowVerificationService } from '../services/escrowVerificationService';
import { escrowProofExportService } from '../services/escrowProofExportService';
import AppError from '../utils/AppError';

export async function exportEscrowProof(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = (req as Request & { user?: { _id?: unknown; id?: unknown; role?: unknown } }).user;
    const id = user?._id ?? user?.id;
    if (!id) throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);
    const escrowId = req.params.id;
    const verification = await escrowVerificationService.getByEscrowId(escrowId, { id: String(id), role: String(user?.role ?? '') });
    const publicUrl = `${env.APP_BASE_URL.replace(/\/$/, '')}/api/v1/escrow/${escrowId}/verification?network=${verification.network}`;
    const pdf = await escrowProofExportService.renderPdf(escrowId, verification, publicUrl);
    res.status(StatusCodes.OK).type('application/pdf').setHeader('Content-Disposition', `attachment; filename="escrow-${escrowId}-proof.pdf"`).send(pdf);
  } catch (error) {
    next(error);
  }
}
