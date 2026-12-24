import mongoose, { Schema, Document, Model, Types } from 'mongoose';

/**
 * Lifecycle states of a delivery handoff (QR) token.
 *
 * A token is created in `issued` and may leave that state exactly once:
 *
 *   issued ──► verified   (scanned successfully; one-time use consumed)
 *          ──► expired    (expiry instant reached before verification)
 *          ──► revoked    (superseded by a re-issued token, or revoked
 *                           explicitly before use)
 *
 * `verified`, `expired` and `revoked` are terminal: no transition out of
 * them is allowed, so a consumed / lapsed / withdrawn token can never be
 * verified (the "reused" guard). Only the SHA-256 hash of a token is ever
 * stored — the raw token exists solely inside the QR code shown to the
 * recipient.
 */
export enum HandoffTokenState {
  ISSUED = 'issued',
  VERIFIED = 'verified',
  EXPIRED = 'expired',
  REVOKED = 'revoked',
}

/** Allowed transitions per state. Terminal states map to an empty list. */
export const HANDOFF_TOKEN_TRANSITIONS: Readonly<
  Record<HandoffTokenState, readonly HandoffTokenState[]>
> = {
  [HandoffTokenState.ISSUED]: [
    HandoffTokenState.VERIFIED,
    HandoffTokenState.EXPIRED,
    HandoffTokenState.REVOKED,
  ],
  [HandoffTokenState.VERIFIED]: [],
  [HandoffTokenState.EXPIRED]: [],
  [HandoffTokenState.REVOKED]: [],
};

export function canTransitionHandoffToken(from: HandoffTokenState, to: HandoffTokenState): boolean {
  return HANDOFF_TOKEN_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Thrown when a transition outside {@link HANDOFF_TOKEN_TRANSITIONS} is attempted. */
export class HandoffTokenTransitionError extends Error {
  public readonly from: HandoffTokenState;
  public readonly to: HandoffTokenState;

  constructor(from: HandoffTokenState, to: HandoffTokenState) {
    super(`Handoff token cannot transition from '${from}' to '${to}'`);
    this.name = 'HandoffTokenTransitionError';
    this.from = from;
    this.to = to;
    Object.setPrototypeOf(this, HandoffTokenTransitionError.prototype);
  }
}

export function assertHandoffTokenTransition(from: HandoffTokenState, to: HandoffTokenState): void {
  if (!canTransitionHandoffToken(from, to)) {
    throw new HandoffTokenTransitionError(from, to);
  }
}

/** Outcome recorded for every scan attempt against a known token. */
export type HandoffScanOutcome = 'verified' | 'invalid' | 'expired' | 'reused' | 'revoked';

export interface IHandoffScanAttempt {
  outcome: HandoffScanOutcome;
  /** Token state after the attempt was processed. */
  resultingState: HandoffTokenState;
  device?: string;
  ip?: string;
  actorId?: string;
  attemptedAt: Date;
}

export interface IHandoffToken extends Document {
  delivery: Types.ObjectId;
  /** SHA-256 hex digest of the raw token. Never selected by default. */
  tokenHash: string;
  state: HandoffTokenState;
  issuedAt: Date;
  expiresAt: Date;
  verifiedAt?: Date;
  expiredAt?: Date;
  revokedAt?: Date;
  revokedReason?: string;
  scanAttempts: IHandoffScanAttempt[];
  createdAt: Date;
  updatedAt: Date;
  /**
   * Move the token to `next`, enforcing the transition guard and stamping
   * the matching lifecycle timestamp. Does not persist — call `save()`.
   * Concurrent writers must prefer the compare-and-swap updates in
   * handoffTokenService; this guard covers in-memory/document writes.
   */
  transitionTo(next: HandoffTokenState, at?: Date, reason?: string): this;
  /** Whether an `issued` token has passed its expiry instant at `now`. */
  isExpiredAt(now?: Date): boolean;
}

const HandoffScanAttemptSchema = new Schema<IHandoffScanAttempt>(
  {
    outcome: {
      type: String,
      enum: ['verified', 'invalid', 'expired', 'reused', 'revoked'],
      required: true,
    },
    resultingState: {
      type: String,
      enum: Object.values(HandoffTokenState),
      required: true,
    },
    device: { type: String, maxlength: 512 },
    ip: { type: String, maxlength: 64 },
    actorId: { type: String, maxlength: 128 },
    attemptedAt: { type: Date, required: true, default: Date.now },
  },
  { _id: false },
);

const HandoffTokenSchema = new Schema<IHandoffToken>(
  {
    delivery: { type: Schema.Types.ObjectId, ref: 'Delivery', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true, select: false },
    state: {
      type: String,
      enum: Object.values(HandoffTokenState),
      default: HandoffTokenState.ISSUED,
      required: true,
      index: true,
    },
    issuedAt: { type: Date, required: true, default: Date.now },
    expiresAt: { type: Date, required: true },
    verifiedAt: { type: Date },
    expiredAt: { type: Date },
    revokedAt: { type: Date },
    revokedReason: { type: String, maxlength: 256 },
    scanAttempts: { type: [HandoffScanAttemptSchema], default: [] },
  },
  { timestamps: true },
);

// Latest token per delivery (handoff status API).
HandoffTokenSchema.index({ delivery: 1, createdAt: -1 });
// Expiry sweeps / lazy-expiry lookups over still-issued tokens.
HandoffTokenSchema.index({ state: 1, expiresAt: 1 });

HandoffTokenSchema.methods.transitionTo = function (
  this: IHandoffToken,
  next: HandoffTokenState,
  at: Date = new Date(),
  reason?: string,
): IHandoffToken {
  assertHandoffTokenTransition(this.state, next);
  this.state = next;
  if (next === HandoffTokenState.VERIFIED) this.verifiedAt = at;
  if (next === HandoffTokenState.EXPIRED) this.expiredAt = at;
  if (next === HandoffTokenState.REVOKED) {
    this.revokedAt = at;
    if (reason) this.revokedReason = reason.slice(0, 256);
  }
  return this;
};

HandoffTokenSchema.methods.isExpiredAt = function (
  this: IHandoffToken,
  now: Date = new Date(),
): boolean {
  return this.state === HandoffTokenState.ISSUED && this.expiresAt.getTime() <= now.getTime();
};

/**
 * Defence in depth for document writes: if `state` was changed on an
 * existing document, the change must be an allowed transition from the
 * state currently persisted. (Query-level CAS updates in the service
 * encode the same guard in their filter and bypass this hook.)
 */
HandoffTokenSchema.pre('save', async function (this: IHandoffToken, next) {
  try {
    if (!this.isNew && this.isModified('state')) {
      const persisted = await (this.constructor as Model<IHandoffToken>)
        .findById(this._id)
        .select('state')
        .lean();
      if (persisted) assertHandoffTokenTransition(persisted.state, this.state);
    }
    next();
  } catch (error) {
    next(error as Error);
  }
});

const HandoffToken: Model<IHandoffToken> =
  (mongoose.models.HandoffToken as Model<IHandoffToken>) ||
  mongoose.model<IHandoffToken>('HandoffToken', HandoffTokenSchema);

export default HandoffToken;
