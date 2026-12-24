/**
 * escrowProofExportService.ts
 *
 * Exports a signed attestation of an escrow's state (issue #367):
 *
 *   GET /api/v1/escrows/:id/proof/export?format=json|pdf
 *
 * The JSON form is the attestation itself; the PDF form is the same
 * attestation rendered by `escrowProofTemplateService`, carrying a
 * scannable verification code that links to the public verification
 * endpoint:
 *
 *   GET /api/v1/escrows/:id/proof/verify?token=…
 *
 * Signing follows the existing proof-of-delivery pattern
 * (`proofOfDeliveryService` / `qrToken`): HMAC-SHA256 over a canonical
 * payload with a validated env secret (`ESCROW_PROOF_ATTESTATION_SECRET`,
 * minimum 16 characters, enforced by the env schema). The canonical form
 * here is key-sorted JSON, so verification does not depend on property
 * insertion order.
 *
 * Access is gated to escrow participants (the delivery's sender, recipient,
 * owner or assigned driver, or the wallet that funded / is entitled to the
 * escrow) and admins. Every successful export is audit-logged.
 */

import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import Escrow, { IEscrow } from '../models/Escrow';
import Delivery from '../models/Delivery';
import AuditLog from '../models/AuditLog';
import { UserRole } from '../interfaces/IUser';
import env from '../config/env';
import logger from '../config/logger';
import AppError from '../utils/AppError';
import { escrowProofTemplateService } from './escrowProofTemplateService';

// ─── Types ────────────────────────────────────────────────────────────────────

export type EscrowProofExportFormat = 'json' | 'pdf';

export const ESCROW_PROOF_EXPORT_FORMATS: readonly EscrowProofExportFormat[] = ['json', 'pdf'];

/** The authenticated caller asking for an export. */
export interface EscrowProofActor {
  id: string;
  role: UserRole | string;
  walletAddress?: string;
}

export interface EscrowProofTransaction {
  hash: string;
  type: string;
  ledger: number | null;
  recordedAt: string;
}

export interface EscrowProofOfDeliverySummary {
  contentHash: string;
  uploadedBy: string;
  uploadedAt: string;
}

/** Everything the signature covers. All values are JSON primitives. */
export interface EscrowProofPayload {
  schema: 'swiftchain.escrow-proof.v1';
  escrowId: string;
  deliveryId: string;
  deliveryStatus: string | null;
  status: string;
  lockStatus: string;
  amount: number;
  assetCode: string | null;
  assetIssuer: string | null;
  contractId: string | null;
  payerAddress: string | null;
  payeeAddress: string | null;
  lockTransactionHash: string | null;
  releaseTransactionHash: string | null;
  refundTransactionHash: string | null;
  lockedAt: string | null;
  releasedAt: string | null;
  refundedAt: string | null;
  transactions: EscrowProofTransaction[];
  proofOfDelivery: EscrowProofOfDeliverySummary | null;
  exportedAt: string;
  exportedBy: string;
}

export interface EscrowProofAttestation {
  payload: EscrowProofPayload;
  /** Key-sorted JSON of `payload` — the exact bytes that were signed. */
  canonicalPayload: string;
  algorithm: 'HMAC-SHA256';
  /** Hex HMAC-SHA256 of `canonicalPayload`. */
  signature: string;
  /** Public verification URL encoded in the PDF's scannable code. */
  verificationUrl: string;
}

export type EscrowProofExportResult =
  | { format: 'json'; attestation: EscrowProofAttestation }
  | { format: 'pdf'; attestation: EscrowProofAttestation; pdf: Buffer; filename: string };

export interface ExportEscrowProofInput {
  escrowId: string;
  format: EscrowProofExportFormat;
  actor: EscrowProofActor;
  ip?: string;
  userAgent?: string;
}

/** Result of the public (unauthenticated) verification endpoint. */
export interface EscrowProofVerification {
  valid: true;
  escrowId: string;
  /** Status/amount captured in the signed export. */
  exportedStatus: string;
  exportedAmount: number;
  assetCode: string | null;
  contractId: string | null;
  exportedAt: string;
  signature: string;
  algorithm: 'HMAC-SHA256';
  /** Live status now, so a holder can see whether state moved since export. */
  currentStatus: string;
  matchesCurrentState: boolean;
}

/** Claims carried (MAC-protected) by the verification token in the QR code. */
interface VerificationTokenClaims {
  escrowId: string;
  exportedAt: string;
  exportedStatus: string;
  exportedAmount: number;
  assetCode: string | null;
  contractId: string | null;
  signature: string;
}

// ─── Canonicalisation & signing ───────────────────────────────────────────────

/** Deterministic JSON: object keys sorted recursively, arrays preserved. */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

function hmacHex(message: string): string {
  return crypto
    .createHmac('sha256', env.ESCROW_PROOF_ATTESTATION_SECRET)
    .update(message)
    .digest('hex');
}

function timingSafeHexEqual(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  return (
    actualBuffer.length > 0 &&
    actualBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

const isoOrNull = (value: Date | undefined | null): string | null =>
  value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null;

// ─── Service ──────────────────────────────────────────────────────────────────

export class EscrowProofExportService {
  /**
   * Export a signed proof attestation for an escrow, as JSON or PDF.
   *
   * @throws {AppError} 400 — malformed escrow id or unsupported format.
   * @throws {AppError} 403 — caller is neither a participant nor an admin.
   * @throws {AppError} 404 — escrow not found.
   */
  async exportProof(input: ExportEscrowProofInput): Promise<EscrowProofExportResult> {
    const { escrowId, format, actor } = input;
    if (!ESCROW_PROOF_EXPORT_FORMATS.includes(format)) {
      throw new AppError(
        `Unsupported export format "${format}". Use "json" or "pdf".`,
        StatusCodes.BAD_REQUEST,
      );
    }
    const escrow = await this.loadEscrow(escrowId);
    const delivery = await Delivery.findById(escrow.delivery)
      .select('sender recipient userId driverId status proofOfDelivery')
      .lean();
    this.assertParticipantOrAdmin(escrow, delivery, actor);

    const payload: EscrowProofPayload = {
      schema: 'swiftchain.escrow-proof.v1',
      escrowId: String(escrow._id),
      deliveryId: String(escrow.delivery),
      deliveryStatus: delivery?.status ?? null,
      status: escrow.status,
      lockStatus: escrow.lockStatus,
      amount: escrow.amount,
      assetCode: escrow.assetCode ?? escrow.asset ?? null,
      assetIssuer: escrow.assetIssuer ?? null,
      contractId: escrow.contractId ?? null,
      payerAddress: escrow.payerAddress ?? escrow.fundedBy ?? null,
      payeeAddress: escrow.payeeAddress ?? null,
      lockTransactionHash: escrow.lockTransactionHash ?? null,
      releaseTransactionHash: escrow.releaseTransactionHash ?? null,
      refundTransactionHash: escrow.refundTransactionHash ?? null,
      lockedAt: isoOrNull(escrow.lockedAt),
      releasedAt: isoOrNull(escrow.releasedAt),
      refundedAt: isoOrNull(escrow.refundedAt),
      transactions: (escrow.transactions ?? []).map((tx) => ({
        hash: tx.hash,
        type: tx.type,
        ledger: tx.ledger ?? null,
        recordedAt: isoOrNull(tx.recordedAt) ?? new Date(0).toISOString(),
      })),
      proofOfDelivery: delivery?.proofOfDelivery
        ? {
            contentHash: delivery.proofOfDelivery.contentHash,
            uploadedBy: delivery.proofOfDelivery.uploadedBy,
            uploadedAt:
              isoOrNull(new Date(delivery.proofOfDelivery.uploadedAt)) ?? new Date(0).toISOString(),
          }
        : null,
      exportedAt: new Date().toISOString(),
      exportedBy: actor.id,
    };

    const canonicalPayload = canonicalize(payload);
    const signature = hmacHex(canonicalPayload);
    const attestation: EscrowProofAttestation = {
      payload,
      canonicalPayload,
      algorithm: 'HMAC-SHA256',
      signature,
      verificationUrl: this.buildVerificationUrl(payload, signature),
    };

    await this.writeAuditLog(input, attestation);

    if (format === 'pdf') {
      return {
        format,
        attestation,
        pdf: escrowProofTemplateService.renderPdf(attestation),
        filename: `escrow-proof-${payload.escrowId}.pdf`,
      };
    }
    return { format, attestation };
  }

  /**
   * Verify an attestation's signature against its payload. Used by tests
   * and available to any holder of the JSON export; constant-time compare,
   * mirroring `proofOfDeliveryService.verifySignedPayload`.
   */
  verifyAttestation(attestation: EscrowProofAttestation): boolean {
    if (!attestation?.payload || !attestation.signature) return false;
    const canonical = canonicalize(attestation.payload);
    if (attestation.canonicalPayload && attestation.canonicalPayload !== canonical) {
      return false;
    }
    return timingSafeHexEqual(attestation.signature, hmacHex(canonical));
  }

  /**
   * Public verification behind the PDF's scannable code. No authentication:
   * possession of the MAC-protected token is the credential, so the
   * endpoint reveals only the exported summary, never the full attestation.
   *
   * @throws {AppError} 400 — malformed escrow id or token.
   * @throws {AppError} 403 — token MAC does not verify for this escrow.
   * @throws {AppError} 404 — escrow not found.
   */
  async verifyPublicProof(escrowId: string, token: string): Promise<EscrowProofVerification> {
    const escrow = await this.loadEscrow(escrowId);
    const claims = this.decodeVerificationToken(token);
    if (claims.escrowId !== String(escrow._id)) {
      throw new AppError('Verification token does not match this escrow.', StatusCodes.FORBIDDEN);
    }
    return {
      valid: true,
      escrowId: claims.escrowId,
      exportedStatus: claims.exportedStatus,
      exportedAmount: claims.exportedAmount,
      assetCode: claims.assetCode,
      contractId: claims.contractId,
      exportedAt: claims.exportedAt,
      signature: claims.signature,
      algorithm: 'HMAC-SHA256',
      currentStatus: escrow.status,
      matchesCurrentState:
        escrow.status === claims.exportedStatus && escrow.amount === claims.exportedAmount,
    };
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private async loadEscrow(escrowId: string): Promise<IEscrow> {
    if (!Types.ObjectId.isValid(escrowId)) {
      throw new AppError('Invalid escrow ID format.', StatusCodes.BAD_REQUEST);
    }
    const escrow = await Escrow.findById(escrowId);
    if (!escrow) {
      throw new AppError('Escrow not found.', StatusCodes.NOT_FOUND);
    }
    return escrow;
  }

  private assertParticipantOrAdmin(
    escrow: IEscrow,
    delivery: {
      sender?: unknown;
      recipient?: unknown;
      userId?: string;
      driverId?: string;
    } | null,
    actor: EscrowProofActor,
  ): void {
    if (actor.role === UserRole.ADMIN) return;
    const participantIds = [
      delivery?.sender,
      delivery?.recipient,
      delivery?.userId,
      delivery?.driverId,
    ]
      .filter((value) => value !== undefined && value !== null && value !== '')
      .map((value) => String(value));
    if (participantIds.includes(actor.id)) return;
    const participantWallets = [escrow.payerAddress, escrow.fundedBy, escrow.payeeAddress].filter(
      (value): value is string => Boolean(value),
    );
    if (actor.walletAddress && participantWallets.includes(actor.walletAddress)) return;
    throw new AppError(
      'Only an escrow participant or an admin may export this proof.',
      StatusCodes.FORBIDDEN,
    );
  }

  private buildVerificationUrl(payload: EscrowProofPayload, signature: string): string {
    const claims: VerificationTokenClaims = {
      escrowId: payload.escrowId,
      exportedAt: payload.exportedAt,
      exportedStatus: payload.status,
      exportedAmount: payload.amount,
      assetCode: payload.assetCode,
      contractId: payload.contractId,
      signature,
    };
    const mac = hmacHex(`escrow-proof-verify:${canonicalize(claims)}`);
    const token = Buffer.from(JSON.stringify({ claims, mac }), 'utf-8').toString('base64url');
    const base = env.APP_BASE_URL.replace(/\/+$/, '');
    return `${base}/api/v1/escrows/${payload.escrowId}/proof/verify?token=${token}`;
  }

  private decodeVerificationToken(token: string): VerificationTokenClaims {
    let parsed: { claims?: VerificationTokenClaims; mac?: string };
    try {
      parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8')) as typeof parsed;
    } catch {
      throw new AppError('Invalid verification token format.', StatusCodes.BAD_REQUEST);
    }
    const claims = parsed?.claims;
    if (
      !claims ||
      typeof claims.escrowId !== 'string' ||
      typeof claims.exportedAt !== 'string' ||
      typeof claims.exportedStatus !== 'string' ||
      typeof claims.exportedAmount !== 'number' ||
      typeof claims.signature !== 'string' ||
      typeof parsed.mac !== 'string'
    ) {
      throw new AppError('Invalid verification token format.', StatusCodes.BAD_REQUEST);
    }
    const expected = hmacHex(`escrow-proof-verify:${canonicalize(claims)}`);
    if (!timingSafeHexEqual(parsed.mac, expected)) {
      throw new AppError('Verification token signature is invalid.', StatusCodes.FORBIDDEN);
    }
    return claims;
  }

  /**
   * Audit-log the export. Follows `escrow.service`'s writeAuditLog: a
   * failed audit write is logged loudly but does not fail the export the
   * participant already authorised.
   */
  private async writeAuditLog(
    input: ExportEscrowProofInput,
    attestation: EscrowProofAttestation,
  ): Promise<void> {
    try {
      await AuditLog.create({
        action: 'escrow.proof.export',
        actor: Types.ObjectId.isValid(input.actor.id) ? new Types.ObjectId(input.actor.id) : null,
        targetType: 'Escrow',
        targetId: new Types.ObjectId(attestation.payload.escrowId),
        description: `Escrow proof exported as ${input.format}`,
        meta: {
          format: input.format,
          signature: attestation.signature,
          deliveryId: attestation.payload.deliveryId,
          exportedAt: attestation.payload.exportedAt,
          ip: input.ip?.slice(0, 64) ?? null,
          userAgent: input.userAgent?.slice(0, 512) ?? null,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      logger.error(
        `[EscrowProofExportService] Failed to audit-log export for escrow ` +
          `${attestation.payload.escrowId}: ${message}`,
      );
    }
  }
}

export const escrowProofExportService = new EscrowProofExportService();
export default escrowProofExportService;
