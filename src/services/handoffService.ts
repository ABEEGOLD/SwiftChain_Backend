import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import AuditLog from '../models/AuditLog';
import Delivery, { DeliveryStatus, IDelivery } from '../models/Delivery';
import Escrow from '../models/Escrow';
import Fleet from '../models/Fleet';
import { UserRole } from '../interfaces/IUser';
import { WebhookEvent } from '../models/WebhookSubscription';
import AppError from '../utils/AppError';
import {
  getQrTokenTtlSeconds,
  hashQrToken,
  QrTokenValidationError,
  QrTokenVersion,
  verifyQrToken,
} from './qrTokenService';
import auditService, { HandoffAuditOutcome } from './auditService';
import { notificationService } from './notificationService';
import { webhookService } from './webhookService';
import { emitHandoffEvent } from '../sockets/connectionHandler';
import deliveryQrService from './deliveryQrService';
import prometheusMetricsService, { ProofVerificationOutcome } from './prometheusMetricsService';

export interface VerifyHandoffInput {
  deliveryId: string;
  token: string;
  device?: string;
  ip?: string;
  actorId?: string;
}

export interface VerifyHandoffResult {
  verified: true;
  deliveryId: string;
  expiresAt: string;
  proofReference: string;
  verificationReference: string;
  tokenVersion: QrTokenVersion;
  legacy: boolean;
}

export type HandoffLifecycleState = 'issued' | 'verified' | 'expired' | 'reused';

export interface OnChainProofPayload {
  contractId: string | null;
  ledgerSequence: number | null;
  transactionHash: string | null;
  confirmationCount: number;
}

export interface HandoffStatusPayload {
  deliveryId: string;
  state: HandoffLifecycleState;
  timestamps: {
    issuedAt: string | null;
    expiresAt: string | null;
    verifiedAt: string | null;
    lastAttemptAt: string | null;
  };
  actorId: string | null;
  onChainProof: OnChainProofPayload | null;
  reason?: string;
}

export interface HandoffStatusResponse {
  httpStatus: number;
  data: HandoffStatusPayload;
  reason?: string;
}

export interface HandoffActorContext {
  userId: string;
  role: string;
}

function mapQrErrorToOutcome(error: unknown): {
  proofOutcome: ProofVerificationOutcome;
  auditOutcome: HandoffAuditOutcome;
  message: string;
} {
  if (error instanceof QrTokenValidationError) {
    switch (error.code) {
      case 'expired':
        return {
          proofOutcome: 'expired',
          auditOutcome: 'expired',
          message: 'QR token has expired',
        };
      case 'forged':
        return { proofOutcome: 'forged', auditOutcome: 'invalid', message: 'QR token is invalid' };
      case 'v1_disabled':
        return {
          proofOutcome: 'malformed',
          auditOutcome: 'invalid',
          message: error.message || 'Legacy v1 QR tokens are disabled',
        };
      case 'malformed':
      case 'unsupported_version':
      default:
        return {
          proofOutcome: 'malformed',
          auditOutcome: 'invalid',
          message: 'QR token is invalid',
        };
    }
  }
  const msg = error instanceof Error ? error.message : '';
  if (msg.includes('expired')) {
    return { proofOutcome: 'expired', auditOutcome: 'expired', message: 'QR token has expired' };
  }
  return { proofOutcome: 'malformed', auditOutcome: 'invalid', message: 'QR token is invalid' };
}

export class HandoffService {
  async verifyHandoff(input: VerifyHandoffInput): Promise<VerifyHandoffResult> {
    const { deliveryId, token, device, ip, actorId } = input;
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', StatusCodes.BAD_REQUEST);
    }

    let decoded;
    try {
      decoded = verifyQrToken(token);
    } catch (error) {
      const mapped = mapQrErrorToOutcome(error);
      prometheusMetricsService.recordHandoffVerification(mapped.proofOutcome);
      await this.recordFailure(
        deliveryId,
        token,
        mapped.auditOutcome,
        device,
        ip,
        actorId,
        undefined,
        mapped.proofOutcome,
      );
      throw new AppError(mapped.message, StatusCodes.BAD_REQUEST);
    }

    const ttlSeconds = getQrTokenTtlSeconds();
    const issuedAtMs = decoded.issuedAt ?? decoded.expiresAt - ttlSeconds * 1000;
    const tokenLifetimeSeconds = Math.max(0, (Date.now() - issuedAtMs) / 1000);

    if (decoded.deliveryId !== deliveryId) {
      prometheusMetricsService.recordHandoffVerification('forged', tokenLifetimeSeconds);
      await this.recordFailure(
        deliveryId,
        token,
        'invalid',
        device,
        ip,
        actorId,
        'QR token does not belong to this delivery',
        'forged',
      );
      throw new AppError('QR token does not belong to this delivery', StatusCodes.BAD_REQUEST);
    }

    // #377 anti-replay: atomically claim the token nonce before marking the
    // delivery used. A replayed/revoked token is rejected (409) and
    // audit-logged inside claimHandoffToken; still emit main's failure
    // notification and record upstream's proof-verification metric (the
    // claim intercepts replays before the reused check below) so
    // subscribers and metrics see the rejected attempt.
    try {
      await deliveryQrService.claimHandoffToken(token, deliveryId, { device, ip, actorId });
    } catch (error) {
      const isConflict = error instanceof AppError && error.statusCode === StatusCodes.CONFLICT;
      prometheusMetricsService.recordHandoffVerification(
        isConflict
          ? 'reused'
          : error instanceof Error && error.message.includes('expired')
            ? 'expired'
            : 'network-failure',
        tokenLifetimeSeconds,
      );
      try {
        const failedDelivery = await Delivery.findById(deliveryId);
        if (failedDelivery) {
          await this.notifyFailure(
            failedDelivery,
            error instanceof Error ? error.message : 'QR token is already used',
          );
        }
      } catch {
        // Notification failures must never replace the verification outcome.
      }
      // Preserve main's HTTP contract for replayed tokens; the claim
      // service's own message distinguishes revocation for direct callers.
      if (isConflict) {
        throw new AppError('QR token is expired or already used', StatusCodes.CONFLICT);
      }
      throw error;
    }

    let delivery: IDelivery | null;
    try {
      delivery = await Delivery.findOneAndUpdate(
        {
          _id: deliveryId,
          status: DeliveryStatus.IN_PROGRESS,
          handoffTokenHash: hashQrToken(token),
          handoffTokenExpiresAt: { $gt: new Date() },
          // #380: regeneration may clear usedAt to null as well as unset it.
          $or: [{ handoffTokenUsedAt: { $exists: false } }, { handoffTokenUsedAt: null }],
        },
        { $set: { handoffTokenUsedAt: new Date() } },
        { new: true, runValidators: true },
      ).lean();
    } catch (error) {
      prometheusMetricsService.recordHandoffVerification('network-failure', tokenLifetimeSeconds);
      await this.recordFailure(
        deliveryId,
        token,
        'network-failure',
        device,
        ip,
        actorId,
        'Database or network failure during handoff verification',
      );
      throw error;
    }

    if (!delivery) {
      prometheusMetricsService.recordHandoffVerification('reused', tokenLifetimeSeconds);
      await this.recordFailure(
        deliveryId,
        token,
        'reused',
        device,
        ip,
        actorId,
        'QR token is expired or already used',
      );
      throw new AppError('QR token is expired or already used', StatusCodes.CONFLICT);
    }

    prometheusMetricsService.recordHandoffVerification('success', tokenLifetimeSeconds);
    await this.recordAudit(deliveryId, token, 'verified', device, ip, actorId);

    const proofReference =
      delivery.proofOfDelivery?.contentHash ??
      delivery.proofOfDelivery?.imageUrl ??
      delivery.handoffTokenHash ??
      deliveryId;
    const verificationReference =
      delivery.handoffTokenUsedAt?.toISOString() ?? new Date().toISOString();

    await this.notifySuccess(delivery, proofReference, verificationReference);

    return {
      verified: true,
      deliveryId,
      expiresAt: new Date(decoded.expiresAt).toISOString(),
      proofReference,
      verificationReference,
      tokenVersion: decoded.version,
      legacy: decoded.legacy,
    };
  }

  /**
   * Emit main's success notifications for a verification performed by
   * another authority (the #376 handoffTokenService lifecycle). Returns
   * the proof/verification references for the response, or null when the
   * delivery no longer exists. Audit is the caller's responsibility.
   */
  async notifyHandoffVerified(
    deliveryId: string,
  ): Promise<{ proofReference: string; verificationReference: string } | null> {
    if (!Types.ObjectId.isValid(deliveryId)) return null;
    const delivery = await Delivery.findById(deliveryId).select(
      '+handoffTokenHash +handoffTokenUsedAt',
    );
    if (!delivery) return null;
    const proofReference =
      delivery.proofOfDelivery?.contentHash ??
      delivery.proofOfDelivery?.imageUrl ??
      delivery.handoffTokenHash ??
      deliveryId;
    const verificationReference =
      delivery.handoffTokenUsedAt?.toISOString() ?? new Date().toISOString();
    await this.notifySuccess(delivery, proofReference, verificationReference);
    return { proofReference, verificationReference };
  }

  /** Emit main's failure notifications; audit is the caller's responsibility. */
  async notifyHandoffFailed(deliveryId: string, reason: string): Promise<void> {
    if (!Types.ObjectId.isValid(deliveryId)) return;
    const delivery = await Delivery.findById(deliveryId).select('+handoffTokenHash');
    if (delivery) await this.notifyFailure(delivery, reason);
  }

  /**
   * Retrieve the current handoff token lifecycle state and on-chain proof context
   * for a delivery, enforcing participant-only RBAC and tenant isolation.
   */
  async getHandoffStatus(
    deliveryId: string,
    actor: HandoffActorContext,
  ): Promise<HandoffStatusResponse> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', StatusCodes.BAD_REQUEST);
    }

    const delivery = await Delivery.findById(deliveryId)
      .select(
        '+handoffTokenHash +handoffTokenExpiresAt +handoffTokenRegeneratedAt +handoffTokenUsedAt',
      )
      .lean();

    if (!delivery) {
      throw new AppError('Delivery not found', StatusCodes.NOT_FOUND);
    }

    const authorized = await this.isAuthorizedParticipant(delivery, actor);
    if (!authorized) {
      throw new AppError(
        'You are not authorized to view handoff status for this delivery',
        StatusCodes.FORBIDDEN,
      );
    }

    if (!delivery.handoffTokenHash) {
      throw new AppError(
        'No handoff token has been issued for this delivery',
        StatusCodes.NOT_FOUND,
      );
    }

    const [latestVerifiedScan, latestScan, escrow] = await Promise.all([
      AuditLog.findOne({
        action: 'handoff.scan',
        targetId: delivery._id,
        'meta.tokenOutcome': { $in: ['verified', 'success'] },
      })
        .sort({ createdAt: -1 })
        .lean(),
      AuditLog.findOne({
        action: 'handoff.scan',
        targetId: delivery._id,
      })
        .sort({ createdAt: -1 })
        .lean(),
      Escrow.findOne({ delivery: delivery._id }).lean(),
    ]);

    const issuedAt =
      delivery.handoffTokenRegeneratedAt?.toISOString() ??
      delivery.createdAt?.toISOString() ??
      null;
    const expiresAt = delivery.handoffTokenExpiresAt?.toISOString() ?? null;
    const verifiedAt = delivery.handoffTokenUsedAt?.toISOString() ?? null;
    const lastAttemptAt =
      (latestScan as { createdAt?: Date } | null)?.createdAt?.toISOString() ?? null;

    if (delivery.handoffTokenUsedAt) {
      const latestOutcome = (latestScan as { meta?: { tokenOutcome?: string } } | null)?.meta
        ?.tokenOutcome;
      const state: HandoffLifecycleState = latestOutcome === 'reused' ? 'reused' : 'verified';

      const latestEscrowTx =
        escrow?.transactions && escrow.transactions.length > 0
          ? escrow.transactions[escrow.transactions.length - 1]
          : undefined;
      const transactionHash =
        escrow?.releaseTransactionHash ??
        escrow?.lockTransactionHash ??
        latestEscrowTx?.hash ??
        null;
      const ledgerSequence = escrow?.lastSyncedLedger ?? latestEscrowTx?.ledger ?? null;
      const onChainProof: OnChainProofPayload = {
        contractId: escrow?.contractId ?? delivery.contractId ?? null,
        ledgerSequence,
        transactionHash,
        confirmationCount: ledgerSequence !== null ? 1 : 0,
      };

      const actorId = (latestVerifiedScan as { actor?: unknown } | null)?.actor
        ? String((latestVerifiedScan as { actor?: unknown }).actor)
        : null;

      return {
        httpStatus: StatusCodes.OK,
        data: {
          deliveryId,
          state,
          timestamps: {
            issuedAt,
            expiresAt,
            verifiedAt,
            lastAttemptAt,
          },
          actorId,
          onChainProof,
        },
      };
    }

    const isExpired =
      delivery.handoffTokenExpiresAt !== undefined &&
      delivery.handoffTokenExpiresAt.getTime() <= Date.now();
    const state: HandoffLifecycleState = isExpired ? 'expired' : 'issued';
    const reason = isExpired
      ? 'Handoff token has expired without verification'
      : 'Handoff token has been issued but has not yet been verified';

    const actorId = (latestScan as { actor?: unknown } | null)?.actor
      ? String((latestScan as { actor?: unknown }).actor)
      : null;

    return {
      httpStatus: StatusCodes.CONFLICT,
      reason,
      data: {
        deliveryId,
        state,
        timestamps: {
          issuedAt,
          expiresAt,
          verifiedAt: null,
          lastAttemptAt,
        },
        actorId,
        onChainProof: null,
        reason,
      },
    };
  }

  private async isAuthorizedParticipant(
    delivery: IDelivery,
    actor: HandoffActorContext,
  ): Promise<boolean> {
    if (actor.role === UserRole.ADMIN) {
      return true;
    }

    const userId = actor.userId;
    if (
      delivery.userId === userId ||
      delivery.driverId === userId ||
      (delivery.sender && String(delivery.sender) === userId) ||
      (delivery.recipient && String(delivery.recipient) === userId)
    ) {
      return true;
    }

    if (
      delivery.driverId &&
      Types.ObjectId.isValid(delivery.driverId) &&
      Types.ObjectId.isValid(userId)
    ) {
      const driverObjId = new Types.ObjectId(delivery.driverId);
      const actorObjId = new Types.ObjectId(userId);
      const matchingFleet = await Fleet.findOne({
        'members.userId': driverObjId,
        $or: [
          { ownerId: actorObjId },
          { members: { $elemMatch: { userId: actorObjId, role: 'admin' } } },
        ],
      })
        .select('_id')
        .lean();

      if (matchingFleet) {
        return true;
      }
    }

    return false;
  }

  private async recordFailure(
    deliveryId: string,
    token: string,
    outcome: HandoffAuditOutcome,
    device?: string,
    ip?: string,
    actorId?: string,
    reason?: string,
    failureReason?: ProofVerificationOutcome,
  ): Promise<void> {
    await this.recordAudit(deliveryId, token, outcome, device, ip, actorId, failureReason);

    try {
      const delivery = await Delivery.findById(deliveryId);
      if (delivery) {
        await this.notifyFailure(
          delivery,
          reason ??
            (outcome === 'expired'
              ? 'QR token has expired'
              : outcome === 'reused'
                ? 'QR token is already used'
                : 'QR token is invalid'),
        );
      }
    } catch {
      // Handoff notification failures must never replace the verification outcome.
    }
  }

  private async recordAudit(
    deliveryId: string,
    token: string,
    outcome: HandoffAuditOutcome,
    device?: string,
    ip?: string,
    actorId?: string,
    failureReason?: ProofVerificationOutcome,
  ): Promise<void> {
    try {
      await auditService.recordHandoffScan({
        deliveryId,
        token: hashQrToken(token),
        outcome,
        failureReason,
        device,
        ip,
        actorId,
      });
      await auditService.flushHandoffScans();
    } catch {
      // Audit persistence is best-effort and must not change handoff outcome.
    }
  }

  private async notifySuccess(
    delivery: IDelivery,
    proofReference: string,
    verificationReference: string,
  ): Promise<void> {
    emitHandoffEvent(String(delivery._id), {
      deliveryId: String(delivery._id),
      event: 'handoff.verified',
      outcome: 'verified',
      proofReference,
      verificationReference,
      handoffTokenHash: delivery.handoffTokenHash,
      occurredAt: new Date().toISOString(),
    });

    await Promise.allSettled([
      notificationService.notifyHandoffVerified(delivery),
      webhookService.dispatchHandoffEvent(delivery, WebhookEvent.HANDOFF_VERIFIED, {
        proofReference,
        verificationReference,
      }),
    ]);
  }

  private async notifyFailure(delivery: IDelivery, reason: string): Promise<void> {
    const proofReference =
      delivery.proofOfDelivery?.contentHash ??
      delivery.proofOfDelivery?.imageUrl ??
      delivery.handoffTokenHash ??
      String(delivery._id);

    emitHandoffEvent(String(delivery._id), {
      deliveryId: String(delivery._id),
      event: 'handoff.failed',
      outcome: 'failed',
      reason,
      proofReference,
      handoffTokenHash: delivery.handoffTokenHash,
      occurredAt: new Date().toISOString(),
    });

    await Promise.allSettled([
      notificationService.notifyHandoffFailed(delivery, reason),
      webhookService.dispatchHandoffEvent(delivery, WebhookEvent.HANDOFF_FAILED, {
        reason,
        proofReference,
      }),
    ]);
  }
}

export const handoffService = new HandoffService();
export default handoffService;
