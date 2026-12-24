import { Types, type FlattenMaps } from 'mongoose';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus, IDelivery } from '../models/Delivery';
import HandoffToken, {
  HandoffScanOutcome,
  HandoffTokenState,
  IHandoffScanAttempt,
  IHandoffToken,
} from '../models/HandoffToken';
import auditService, { HandoffAuditOutcome } from './auditService';
import { hashQrToken, verifyQrToken } from '../utils/qrToken';
import AppError from '../utils/AppError';

/**
 * Handoff (QR) token lifecycle service — the Service layer between
 * handoffController and the HandoffToken model.
 *
 * State machine (see models/HandoffToken.ts):
 *   issued ──► verified | expired | revoked   (all terminal)
 *
 * Verification is one-time: the issued ──► verified move is a
 * compare-and-swap (`findOneAndUpdate` filtered on `state: 'issued'`), so
 * concurrent scans of the same QR code cannot both succeed. Every scan
 * attempt against a known token is persisted on the token document and
 * mirrored to the audit log; attempts with an unrecognised token exist
 * only in the audit log (there is no token document to attach them to).
 * Only token hashes are stored or logged — never the raw token.
 *
 * Compatibility: the legacy `handoffToken*` fields on Delivery are still
 * written at issuance (delivery.service) and `handoffTokenUsedAt` is set
 * here on verification. Tokens issued before this lifecycle existed have
 * no HandoffToken document; they are backfilled from the Delivery fields
 * on first verify/revoke, and reported as `source: 'delivery-legacy'` by
 * the status API until then.
 */

export interface HandoffScanContext {
  device?: string;
  ip?: string;
  actorId?: string;
}

export interface HandoffTokenStatusView {
  deliveryId: string;
  /** Current lifecycle state, or null when no token was ever issued. */
  state: HandoffTokenState | null;
  issuedAt: Date | null;
  expiresAt: Date | null;
  verifiedAt: Date | null;
  expiredAt: Date | null;
  revokedAt: Date | null;
  revokedReason: string | null;
  scanAttemptCount: number;
  lastScanAttempt: IHandoffScanAttempt | null;
  source: 'handoff-token' | 'delivery-legacy' | null;
}

export interface VerifyHandoffTokenResult {
  verified: true;
  deliveryId: string;
  state: HandoffTokenState.VERIFIED;
  verifiedAt: Date;
  expiresAt: number;
}

const LEGACY_HANDOFF_FIELDS =
  '+handoffTokenHash +handoffTokenExpiresAt +handoffTokenRegeneratedAt +handoffTokenUsedAt';

/** Lean (plain-object) shape returned by `HandoffToken.findOne(...).lean()`. */
type LeanHandoffToken = FlattenMaps<IHandoffToken> & { _id: Types.ObjectId };

function attempt(
  outcome: HandoffScanOutcome,
  resultingState: HandoffTokenState,
  ctx: HandoffScanContext,
  at: Date,
): IHandoffScanAttempt {
  return {
    outcome,
    resultingState,
    device: ctx.device?.slice(0, 512),
    ip: ctx.ip?.slice(0, 64),
    actorId: ctx.actorId?.slice(0, 128),
    attemptedAt: at,
  };
}

function toStatusView(
  deliveryId: string,
  token: Pick<
    IHandoffToken,
    | 'state'
    | 'issuedAt'
    | 'expiresAt'
    | 'verifiedAt'
    | 'expiredAt'
    | 'revokedAt'
    | 'revokedReason'
    | 'scanAttempts'
  >,
): HandoffTokenStatusView {
  const attempts = token.scanAttempts ?? [];
  return {
    deliveryId,
    state: token.state,
    issuedAt: token.issuedAt ?? null,
    expiresAt: token.expiresAt ?? null,
    verifiedAt: token.verifiedAt ?? null,
    expiredAt: token.expiredAt ?? null,
    revokedAt: token.revokedAt ?? null,
    revokedReason: token.revokedReason ?? null,
    scanAttemptCount: attempts.length,
    lastScanAttempt: attempts.length ? attempts[attempts.length - 1] : null,
    source: 'handoff-token',
  };
}

export class HandoffTokenService {
  /**
   * Record a newly issued token. Any still-`issued` token for the same
   * delivery is revoked as superseded, so at most one token per delivery
   * can ever verify.
   */
  async issueToken(input: {
    deliveryId: string;
    tokenHash: string;
    expiresAt: Date;
    issuedAt?: Date;
  }): Promise<HandoffTokenStatusView> {
    if (!Types.ObjectId.isValid(input.deliveryId)) {
      throw new AppError('Invalid delivery id', StatusCodes.BAD_REQUEST);
    }
    const issuedAt = input.issuedAt ?? new Date();
    await HandoffToken.updateMany(
      {
        delivery: input.deliveryId,
        state: HandoffTokenState.ISSUED,
        tokenHash: { $ne: input.tokenHash },
      },
      {
        $set: {
          state: HandoffTokenState.REVOKED,
          revokedAt: issuedAt,
          revokedReason: 'superseded by a newly issued token',
        },
      },
    );
    const token = await HandoffToken.findOneAndUpdate(
      { tokenHash: input.tokenHash },
      {
        $setOnInsert: {
          delivery: new Types.ObjectId(input.deliveryId),
          tokenHash: input.tokenHash,
          state: HandoffTokenState.ISSUED,
          issuedAt,
          expiresAt: input.expiresAt,
          scanAttempts: [],
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean();
    if (!token)
      throw new AppError('Failed to record handoff token', StatusCodes.INTERNAL_SERVER_ERROR);
    return toStatusView(input.deliveryId, token);
  }

  /**
   * Verify a scanned token exactly once. Rejects (and persists the scan
   * attempt) when the token is invalid, belongs to another delivery, or
   * is already verified (reused), expired or revoked.
   */
  async verifyToken(input: {
    deliveryId: string;
    token: string;
    context?: HandoffScanContext;
    now?: Date;
  }): Promise<VerifyHandoffTokenResult> {
    const { deliveryId } = input;
    const ctx = input.context ?? {};
    const now = input.now ?? new Date();
    const tokenHash = hashQrToken(input.token);

    let decoded: { deliveryId: string; expiresAt: number };
    try {
      decoded = verifyQrToken(input.token);
    } catch (error) {
      const expired = error instanceof Error && error.message.includes('expired');
      const outcome: HandoffAuditOutcome = expired ? 'expired' : 'invalid';
      await this.recordAttemptForHash(tokenHash, outcome, ctx, now, expired);
      await this.audit(deliveryId, tokenHash, outcome, ctx);
      throw new AppError(
        expired ? 'QR token has expired' : 'Invalid QR token',
        expired ? StatusCodes.GONE : StatusCodes.BAD_REQUEST,
      );
    }

    if (decoded.deliveryId !== deliveryId) {
      await this.recordAttemptForHash(tokenHash, 'invalid', ctx, now, false);
      await this.audit(deliveryId, tokenHash, 'invalid', ctx);
      throw new AppError('QR token does not belong to this delivery', StatusCodes.BAD_REQUEST);
    }

    const delivery = Types.ObjectId.isValid(deliveryId)
      ? await Delivery.findById(deliveryId).select(LEGACY_HANDOFF_FIELDS).lean()
      : null;
    if (!delivery) {
      await this.audit(deliveryId, tokenHash, 'invalid', ctx);
      throw new AppError('Delivery not found', StatusCodes.NOT_FOUND);
    }

    let token = await HandoffToken.findOne({ tokenHash }).lean();
    if (!token) token = await this.backfillFromDelivery(delivery, tokenHash, now);
    if (!token) {
      // Valid signature, but never issued (or superseded before the
      // lifecycle model existed). Keep the legacy 409 contract.
      await this.audit(deliveryId, tokenHash, 'invalid', ctx);
      throw new AppError('QR token is expired or already used', StatusCodes.CONFLICT);
    }
    if (String(token.delivery) !== deliveryId) {
      await this.pushAttempt(token._id, attempt('invalid', token.state, ctx, now));
      await this.audit(deliveryId, tokenHash, 'invalid', ctx);
      throw new AppError('QR token does not belong to this delivery', StatusCodes.BAD_REQUEST);
    }

    // A still-issued token that is no longer the delivery's current token
    // was superseded outside issueToken (e.g. legacy regeneration): revoke
    // it rather than letting it verify.
    if (
      token.state === HandoffTokenState.ISSUED &&
      delivery.handoffTokenHash &&
      delivery.handoffTokenHash !== tokenHash
    ) {
      const revoked = await HandoffToken.findOneAndUpdate(
        { _id: token._id, state: HandoffTokenState.ISSUED },
        {
          $set: {
            state: HandoffTokenState.REVOKED,
            revokedAt: now,
            revokedReason: 'superseded by a newly issued token',
          },
          $push: { scanAttempts: attempt('revoked', HandoffTokenState.REVOKED, ctx, now) },
        },
        { new: true },
      ).lean();
      if (revoked) {
        await this.audit(deliveryId, tokenHash, 'revoked', ctx);
        throw new AppError('QR token has been revoked', StatusCodes.CONFLICT);
      }
      token = (await HandoffToken.findById(token._id).lean()) ?? token;
    }

    if (
      token.state === HandoffTokenState.ISSUED &&
      delivery.status !== DeliveryStatus.IN_PROGRESS
    ) {
      await this.pushAttempt(token._id, attempt('invalid', token.state, ctx, now));
      await this.audit(deliveryId, tokenHash, 'invalid', ctx);
      throw new AppError(
        `Delivery is not eligible for handoff verification. Current status: ${delivery.status}`,
        StatusCodes.CONFLICT,
      );
    }

    // One-time verification: only the scan that wins this CAS succeeds.
    const verified = await HandoffToken.findOneAndUpdate(
      { _id: token._id, state: HandoffTokenState.ISSUED, expiresAt: { $gt: now } },
      {
        $set: { state: HandoffTokenState.VERIFIED, verifiedAt: now },
        $push: { scanAttempts: attempt('verified', HandoffTokenState.VERIFIED, ctx, now) },
      },
      { new: true },
    ).lean();

    if (verified) {
      // Keep the legacy Delivery fields in step (best effort: the token
      // document is the source of truth if the hash rotated concurrently).
      await Delivery.updateOne(
        { _id: deliveryId, handoffTokenHash: tokenHash },
        { $set: { handoffTokenUsedAt: now } },
      );
      await this.audit(deliveryId, tokenHash, 'verified', ctx);
      return {
        verified: true,
        deliveryId,
        state: HandoffTokenState.VERIFIED,
        verifiedAt: now,
        expiresAt: decoded.expiresAt,
      };
    }

    // CAS lost: the token is in a terminal state (or lapsed). Report the
    // precise reason and persist the denied attempt.
    const current = (await HandoffToken.findById(token._id).lean()) ?? token;
    if (current.state === HandoffTokenState.ISSUED) {
      // Issued but past expiresAt: lazily expire, then deny as expired.
      await HandoffToken.findOneAndUpdate(
        { _id: token._id, state: HandoffTokenState.ISSUED },
        {
          $set: { state: HandoffTokenState.EXPIRED, expiredAt: now },
          $push: { scanAttempts: attempt('expired', HandoffTokenState.EXPIRED, ctx, now) },
        },
      );
      await this.audit(deliveryId, tokenHash, 'expired', ctx);
      throw new AppError('QR token has expired', StatusCodes.GONE);
    }
    const denied: Record<string, { outcome: HandoffScanOutcome; message: string; status: number }> =
      {
        [HandoffTokenState.VERIFIED]: {
          outcome: 'reused',
          message: 'QR token has already been used',
          status: StatusCodes.CONFLICT,
        },
        [HandoffTokenState.REVOKED]: {
          outcome: 'revoked',
          message: 'QR token has been revoked',
          status: StatusCodes.CONFLICT,
        },
        [HandoffTokenState.EXPIRED]: {
          outcome: 'expired',
          message: 'QR token has expired',
          status: StatusCodes.GONE,
        },
      };
    const denial = denied[current.state];
    await this.pushAttempt(token._id, attempt(denial.outcome, current.state, ctx, now));
    await this.audit(deliveryId, tokenHash, denial.outcome, ctx);
    throw new AppError(denial.message, denial.status);
  }

  /** Current token state for a delivery (latest issued token). */
  async getStatus(deliveryId: string, now: Date = new Date()): Promise<HandoffTokenStatusView> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery id', StatusCodes.BAD_REQUEST);
    }
    const delivery = await Delivery.findById(deliveryId).select(LEGACY_HANDOFF_FIELDS).lean();
    if (!delivery) throw new AppError('Delivery not found', StatusCodes.NOT_FOUND);

    let token = await HandoffToken.findOne({ delivery: deliveryId }).sort({ createdAt: -1 }).lean();
    if (
      token &&
      token.state === HandoffTokenState.ISSUED &&
      token.expiresAt.getTime() <= now.getTime()
    ) {
      // Lazy expiry so the reported state is never stale. Not a scan, so
      // no scan attempt is recorded.
      token =
        (await HandoffToken.findOneAndUpdate(
          { _id: token._id, state: HandoffTokenState.ISSUED },
          { $set: { state: HandoffTokenState.EXPIRED, expiredAt: now } },
          { new: true },
        ).lean()) ?? token;
    }
    if (token) return toStatusView(deliveryId, token);

    if (!delivery.handoffTokenHash) {
      return {
        deliveryId,
        state: null,
        issuedAt: null,
        expiresAt: null,
        verifiedAt: null,
        expiredAt: null,
        revokedAt: null,
        revokedReason: null,
        scanAttemptCount: 0,
        lastScanAttempt: null,
        source: null,
      };
    }
    // Token issued before the lifecycle model: derive state from the
    // legacy Delivery fields without persisting anything on a read.
    const expiresAt = delivery.handoffTokenExpiresAt ?? null;
    const state = delivery.handoffTokenUsedAt
      ? HandoffTokenState.VERIFIED
      : expiresAt && expiresAt.getTime() <= now.getTime()
        ? HandoffTokenState.EXPIRED
        : HandoffTokenState.ISSUED;
    return {
      deliveryId,
      state,
      issuedAt: delivery.handoffTokenRegeneratedAt ?? null,
      expiresAt,
      verifiedAt: delivery.handoffTokenUsedAt ?? null,
      expiredAt: state === HandoffTokenState.EXPIRED ? expiresAt : null,
      revokedAt: null,
      revokedReason: null,
      scanAttemptCount: 0,
      lastScanAttempt: null,
      source: 'delivery-legacy',
    };
  }

  /** Revoke the delivery's current token. Only valid from `issued`. */
  async revokeCurrentToken(
    deliveryId: string,
    reason?: string,
    now: Date = new Date(),
  ): Promise<HandoffTokenStatusView> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery id', StatusCodes.BAD_REQUEST);
    }
    const delivery = await Delivery.findById(deliveryId).select(LEGACY_HANDOFF_FIELDS).lean();
    if (!delivery) throw new AppError('Delivery not found', StatusCodes.NOT_FOUND);

    let token = await HandoffToken.findOne({ delivery: deliveryId }).sort({ createdAt: -1 }).lean();
    if (!token && delivery.handoffTokenHash) {
      token = await this.backfillFromDelivery(delivery, delivery.handoffTokenHash, now);
    }
    if (!token) {
      throw new AppError(
        'No handoff token has been issued for this delivery',
        StatusCodes.NOT_FOUND,
      );
    }
    if (token.state !== HandoffTokenState.ISSUED) {
      throw new AppError(
        `Handoff token cannot transition from '${token.state}' to '${HandoffTokenState.REVOKED}'`,
        StatusCodes.CONFLICT,
      );
    }
    const revoked = await HandoffToken.findOneAndUpdate(
      { _id: token._id, state: HandoffTokenState.ISSUED },
      {
        $set: {
          state: HandoffTokenState.REVOKED,
          revokedAt: now,
          revokedReason: (reason ?? 'revoked by request').slice(0, 256),
        },
      },
      { new: true },
    ).lean();
    if (!revoked) {
      const current = await HandoffToken.findById(token._id).lean();
      throw new AppError(
        `Handoff token cannot transition from '${current?.state}' to '${HandoffTokenState.REVOKED}'`,
        StatusCodes.CONFLICT,
      );
    }
    return toStatusView(deliveryId, revoked);
  }

  /** Sweep: expire every still-issued token past its expiry. Returns count. */
  async expireIssuedTokens(now: Date = new Date()): Promise<number> {
    const result = await HandoffToken.updateMany(
      { state: HandoffTokenState.ISSUED, expiresAt: { $lte: now } },
      { $set: { state: HandoffTokenState.EXPIRED, expiredAt: now } },
    );
    return result.modifiedCount;
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private async audit(
    deliveryId: string,
    tokenHash: string,
    outcome: HandoffAuditOutcome,
    ctx: HandoffScanContext,
  ): Promise<void> {
    await auditService.recordHandoffScan({
      deliveryId,
      token: tokenHash,
      outcome,
      device: ctx.device,
      ip: ctx.ip,
      actorId: ctx.actorId,
    });
    await auditService.flushHandoffScans();
  }

  private async pushAttempt(
    tokenId: Types.ObjectId,
    scanAttempt: IHandoffScanAttempt,
  ): Promise<void> {
    await HandoffToken.updateOne({ _id: tokenId }, { $push: { scanAttempts: scanAttempt } });
  }

  /**
   * Persist a scan attempt for a token identified only by hash (signature
   * or delivery mismatch failures). With `expireIfIssued`, an issued token
   * whose signed payload has lapsed is transitioned to `expired` in the
   * same update. Unknown hashes have no document to attach to.
   */
  private async recordAttemptForHash(
    tokenHash: string,
    outcome: HandoffScanOutcome,
    ctx: HandoffScanContext,
    now: Date,
    expireIfIssued: boolean,
  ): Promise<void> {
    if (expireIfIssued) {
      const expired = await HandoffToken.findOneAndUpdate(
        { tokenHash, state: HandoffTokenState.ISSUED },
        {
          $set: { state: HandoffTokenState.EXPIRED, expiredAt: now },
          $push: { scanAttempts: attempt(outcome, HandoffTokenState.EXPIRED, ctx, now) },
        },
        { new: true },
      ).lean();
      if (expired) return;
    }
    const token = await HandoffToken.findOne({ tokenHash }).select('state').lean();
    if (token) await this.pushAttempt(token._id, attempt(outcome, token.state, ctx, now));
  }

  /**
   * Create the lifecycle document for a token issued before this model
   * existed, deriving its state from the legacy Delivery fields. Returns
   * null when the hash is not the delivery's current legacy token.
   */
  private async backfillFromDelivery(
    delivery: Pick<
      IDelivery,
      | '_id'
      | 'handoffTokenHash'
      | 'handoffTokenExpiresAt'
      | 'handoffTokenRegeneratedAt'
      | 'handoffTokenUsedAt'
      | 'createdAt'
    >,
    tokenHash: string,
    now: Date,
  ): Promise<LeanHandoffToken | null> {
    if (!delivery.handoffTokenHash || delivery.handoffTokenHash !== tokenHash) return null;
    const expiresAt = delivery.handoffTokenExpiresAt ?? now;
    const state = delivery.handoffTokenUsedAt
      ? HandoffTokenState.VERIFIED
      : expiresAt.getTime() <= now.getTime()
        ? HandoffTokenState.EXPIRED
        : HandoffTokenState.ISSUED;
    try {
      const created = await HandoffToken.create({
        delivery: delivery._id,
        tokenHash,
        state,
        issuedAt: delivery.handoffTokenRegeneratedAt ?? delivery.createdAt ?? now,
        expiresAt,
        verifiedAt: delivery.handoffTokenUsedAt,
        expiredAt: state === HandoffTokenState.EXPIRED ? expiresAt : undefined,
        scanAttempts: [],
      });
      return HandoffToken.findById(created._id).lean();
    } catch (error) {
      // Concurrent backfill/issuance won the unique tokenHash index.
      if ((error as { code?: number }).code === 11000) {
        return HandoffToken.findOne({ tokenHash }).lean();
      }
      throw error;
    }
  }
}

export const handoffTokenService = new HandoffTokenService();
export default handoffTokenService;
