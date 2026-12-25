import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import {
  escrowProofExportService,
  ESCROW_PROOF_EXPORT_FORMATS,
  EscrowProofExportFormat,
} from '../services/escrowProofExportService';
import type { IUser } from '../interfaces/IUser';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';

/**
 * Escrow proof export (issue #367).
 *
 *   GET /api/v1/escrows/:id/proof/export?format=json|pdf  (participant/admin)
 *   GET /api/v1/escrows/:id/proof/verify?token=…          (public, QR target)
 *
 * The controller only parses/validates HTTP input and shapes the response;
 * authorisation, signing, PDF rendering and audit logging live in
 * `escrowProofExportService`.
 */
export class EscrowProofExportController {
  async exportProof(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = (req as Request & { user?: IUser }).user;
      if (!user) {
        throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);
      }

      const rawFormat = typeof req.query.format === 'string' ? req.query.format : 'json';
      if (!ESCROW_PROOF_EXPORT_FORMATS.includes(rawFormat as EscrowProofExportFormat)) {
        throw new AppError(
          `Unsupported export format "${rawFormat}". Use "json" or "pdf".`,
          StatusCodes.BAD_REQUEST,
        );
      }
      const format = rawFormat as EscrowProofExportFormat;

      const result = await escrowProofExportService.exportProof({
        escrowId: req.params.id,
        format,
        actor: {
          id: String(user._id),
          role: user.role,
          walletAddress: user.walletAddress,
        },
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });

      if (result.format === 'pdf') {
        res
          .status(StatusCodes.OK)
          .type('application/pdf')
          .set('Content-Disposition', `attachment; filename="${result.filename}"`)
          .send(result.pdf);
        return;
      }

      res.set(
        'Content-Disposition',
        `attachment; filename="escrow-proof-${result.attestation.payload.escrowId}.json"`,
      );
      sendSuccess(res, result.attestation, 'Escrow proof exported successfully', StatusCodes.OK);
    } catch (error) {
      next(error);
    }
  }

  async verifyProof(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const token = typeof req.query.token === 'string' ? req.query.token : '';
      if (!token) {
        throw new AppError('Verification token is required.', StatusCodes.BAD_REQUEST);
      }
      const verification = await escrowProofExportService.verifyPublicProof(req.params.id, token);
      sendSuccess(res, verification, 'Escrow proof verified', StatusCodes.OK);
    } catch (error) {
      next(error);
    }
  }
}

export const escrowProofExportController = new EscrowProofExportController();
export default escrowProofExportController;
