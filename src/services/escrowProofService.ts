import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import env from '../config/env';
import logger from '../config/logger';
import type { EscrowVerificationResponse } from '../interfaces/escrowVerification';
import { escrowProofRepository, EscrowProofRepository } from '../repositories/EscrowProofRepository';
import AppError from '../utils/AppError';
import prometheusMetricsService from './prometheusMetricsService';

interface PublicProofTokenPayload {
  proofId: string;
  network: string;
  exp: number;
}

export interface PublicEscrowProof {
  id: string;
  escrowId: string;
  network: string;
  ledger: number | null;
  expiresAt: string;
  payload: Record<string, unknown>;
}

export class EscrowProofService {
  constructor(
    private readonly proofs: EscrowProofRepository = escrowProofRepository,
    private readonly signingSecret = env.ESCROW_VERIFICATION_SIGNING_SECRET,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async createPublicLink(
    escrowId: string,
    verification: EscrowVerificationResponse,
    network = env.STELLAR_NETWORK,
  ): Promise<{ url: string; expiresAt: string; proofId: string }> {
    this.assertSigningSecret();
    const now = this.now();
    const expiresAt = new Date(now.getTime() + env.ESCROW_PUBLIC_PROOF_TTL_SECONDS * 1000);
    const retainedUntil = new Date(
      now.getTime() + env.ESCROW_PROOF_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );

    const proof = await this.proofs.create({
      escrow: new Types.ObjectId(escrowId),
      network,
      ledger: verification.proof.ledger,
      payload: verification as unknown as Record<string, unknown>,
      state: 'active',
      expiresAt,
      retainedUntil,
      disputeProtected: false,
      auditProtected: false,
    });
    const token = this.signToken({
      proofId: String(proof._id),
      network,
      exp: Math.floor(expiresAt.getTime() / 1000),
    });
    await this.proofs.updateById(String(proof._id), {
      $set: { publicTokenDigest: crypto.createHash('sha256').update(token).digest('hex') },
    });
    prometheusMetricsService.recordEscrowProofStored();

    return {
      proofId: String(proof._id),
      expiresAt: expiresAt.toISOString(),
      url: `${env.APP_BASE_URL.replace(/\/$/, '')}/api/v1/public/escrow-proofs/${token}`,
    };
  }

  async getPublicProof(token: string): Promise<PublicEscrowProof> {
    const tokenPayload = this.verifyToken(token);
    const proof = await this.proofs.findById(tokenPayload.proofId);
    if (!proof || proof.state === 'purged') {
      throw new AppError(
        'The escrow proof has expired under the configured retention policy.',
        StatusCodes.GONE,
        true,
        'ESCROW_PROOF_EXPIRED',
      );
    }

    const digest = crypto.createHash('sha256').update(token).digest('hex');
    if (!proof.publicTokenDigest || !this.constantTimeEqual(proof.publicTokenDigest, digest)) {
      throw new AppError('Public proof link is invalid.', StatusCodes.UNAUTHORIZED, true, 'PROOF_LINK_INVALID');
    }
    if (proof.network !== tokenPayload.network) {
      throw new AppError('Public proof network does not match its signed link.', StatusCodes.CONFLICT, true, 'PROOF_NETWORK_MISMATCH');
    }

    const now = this.now();
    if (proof.expiresAt.getTime() <= now.getTime() || tokenPayload.exp * 1000 <= now.getTime()) {
      if (proof.state !== 'expired') {
        await this.proofs.updateById(String(proof._id), {
          $set: { state: 'expired', expiredAt: now },
        });
      }
      logger.info('[EscrowProofService] Public proof link expired', {
        proofId: String(proof._id),
        expiresAt: proof.expiresAt.toISOString(),
      });
      throw new AppError(
        `Public proof link expired at ${proof.expiresAt.toISOString()}.`,
        StatusCodes.GONE,
        true,
        'PROOF_LINK_EXPIRED',
      );
    }

    prometheusMetricsService.recordEscrowPublicProofView();
    return {
      id: String(proof._id),
      escrowId: String(proof.escrow),
      network: proof.network,
      ledger: proof.ledger,
      expiresAt: proof.expiresAt.toISOString(),
      payload: proof.payload,
    };
  }

  async purgeExpiredProofs(): Promise<{ purged: number; durationMs: number }> {
    const startedAt = Date.now();
    const purged = await this.proofs.purgeExpired(this.now(), env.ESCROW_PROOF_PURGE_BATCH_SIZE);
    prometheusMetricsService.recordEscrowProofPurged(purged.length);
    const durationMs = Date.now() - startedAt;
    logger.info('[EscrowProofService] Escrow proof retention purge completed', {
      purged: purged.length,
      durationMs,
      batchSize: env.ESCROW_PROOF_PURGE_BATCH_SIZE,
    });
    return { purged: purged.length, durationMs };
  }

  private signToken(payload: PublicProofTokenPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = crypto.createHmac('sha256', this.signingSecret).update(encoded).digest('base64url');
    return `${encoded}.${signature}`;
  }

  private verifyToken(token: string): PublicProofTokenPayload {
    this.assertSigningSecret();
    const [encoded, suppliedSignature, extra] = token.split('.');
    if (!encoded || !suppliedSignature || extra) {
      throw new AppError('Public proof link is malformed.', StatusCodes.BAD_REQUEST, true, 'PROOF_LINK_MALFORMED');
    }
    const expected = crypto.createHmac('sha256', this.signingSecret).update(encoded).digest('base64url');
    if (!this.constantTimeEqual(expected, suppliedSignature)) {
      throw new AppError('Public proof link signature is invalid.', StatusCodes.UNAUTHORIZED, true, 'PROOF_LINK_INVALID');
    }
    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as PublicProofTokenPayload;
      if (!payload.proofId || !payload.network || !Number.isSafeInteger(payload.exp)) throw new Error();
      return payload;
    } catch {
      throw new AppError('Public proof link payload is invalid.', StatusCodes.BAD_REQUEST, true, 'PROOF_LINK_MALFORMED');
    }
  }

  private assertSigningSecret(): void {
    if (this.signingSecret.length < 32) {
      throw new AppError(
        'Escrow proof signing is not configured.',
        StatusCodes.SERVICE_UNAVAILABLE,
        true,
        'ESCROW_ATTESTATION_NOT_CONFIGURED',
      );
    }
  }

  private constantTimeEqual(left: string, right: string): boolean {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
  }
}

export const escrowProofService = new EscrowProofService();
