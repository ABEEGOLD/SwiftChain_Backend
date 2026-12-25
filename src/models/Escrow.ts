// src/models/Escrow.ts
import mongoose, { Schema, Document, Model, Types } from 'mongoose';

/** Lifecycle of funds held in a Soroban escrow contract for a delivery. */
export enum EscrowStatus {
  PENDING = 'pending',
  LOCKED = 'locked',
  RELEASED = 'released',
  REFUNDED = 'refunded',
  DISPUTED = 'disputed',
  /** Lock TTL elapsed without resolution — flagged for admin review. */
  EXPIRED = 'expired',
  /** An admin closed out an expired escrow. */
  RESOLVED = 'resolved',
}

/**
 * Alias for lock status — kept for backward compatibility. Both `status` and
 * `lockStatus` are persisted on the schema so the two code paths that evolved
 * in parallel (lifecycle `status` vs. lock-state `lockStatus`) keep working.
 */
export enum EscrowLockStatus {
  PENDING = 'pending',
  LOCKED = 'locked',
  RELEASED = 'released',
  REFUNDED = 'refunded',
  DISPUTED = 'disputed',
  EXPIRED = 'expired',
}

/** Escrow states in which funds are actually held by the contract. */
const FUNDS_HELD_STATUSES: ReadonlySet<EscrowStatus> = new Set([
  EscrowStatus.LOCKED,
  EscrowStatus.DISPUTED,
]);

/** Escrow states that can no longer change. */
const TERMINAL_STATUSES: ReadonlySet<EscrowStatus> = new Set([
  EscrowStatus.RELEASED,
  EscrowStatus.REFUNDED,
  EscrowStatus.RESOLVED,
]);

/** The recorded result of the most recent balance verification (#349). */
export interface IEscrowBalanceVerification {
  state: 'match' | 'mismatch' | 'unavailable';
  checkedAt: Date;
  /** Locked amount on record, in `assetCode` units. */
  localAmount: number;
  /** Contract balance in stroops, as a string so precision survives. */
  onChainBalance?: string | null;
  /** Locked amount expressed in stroops, for a like-for-like comparison. */
  localBalance?: string | null;
  assetCode: string;
  /** Why the comparison could not be made, or how it differed. */
  reason?: string | null;
}

/** The kind of on‑chain operation a recorded transaction hash represents. */
export type EscrowTransactionType = 'fund' | 'release' | 'refund';

export interface IEscrowTransaction {
  hash: string;
  type: EscrowTransactionType;
  ledger?: number;
  recordedAt: Date;
}

export interface IEscrow extends Document {
  /** Reference to the delivery this escrow secures. */
  delivery: Types.ObjectId;
  /** Current escrow lifecycle state. */
  status: EscrowStatus;
  /** Lock-state alias of `status` (legacy API consumers). */
  lockStatus: EscrowLockStatus;
  /** Escrowed amount, denominated in `assetCode` units (not stroops). */
  amount: number;
  /** Asset code of the escrowed funds (e.g. `XLM`, `USDC`). */
  assetCode: string;
  /** Asset code (legacy alias of `assetCode`, e.g. `XLM`, `USDC`). */
  asset: string;
  /** Issuer account for non‑native assets. */
  assetIssuer?: string;
  /** Soroban contract id (`C...`) holding the funds. */
  contractId?: string;
  /** Stellar account funding the escrow. */
  payerAddress?: string;
  /** Stellar account funding the escrow (legacy alias of `payerAddress`). */
  fundedBy?: string;
  /** Stellar account entitled to the funds on release. */
  payeeAddress?: string;
  /** Transaction hash of the successful lock invocation. */
  lockTransactionHash?: string;
  /** Transaction hash of the successful release invocation. */
  releaseTransactionHash?: string;
  /** Transaction hash of the successful refund invocation. */
  refundTransactionHash?: string;
  lockedAt?: Date;
  releasedAt?: Date;
  refundedAt?: Date;
  /** Ledger sequence of the last on‑chain event applied to this record. */
  lastSyncedLedger?: number;
  /** Result of the most recent asset/balance verification against the contract. */
  balanceVerification?: IEscrowBalanceVerification;
  /** Reason recorded when the escrow moved to `disputed`. */
  disputeReason?: string;
  /** Expiry, flagging and resolution audit fields for the escrow lifecycle. */
  /** Absolute point in time after which the lock is considered stale. */
  expiresAt?: Date;
  /** When the escrow transitioned to `expired`. */
  expiredAt?: Date;
  /** When the expiry scan flagged the escrow. */
  flaggedAt?: Date;
  /** Soroban ledger sequence at which the expiry was detected (audit trail). */
  flaggedLedger?: number;
  /** When an admin resolved the expired escrow. */
  resolvedAt?: Date;
  /** Admin who resolved the expired escrow. */
  resolvedBy?: string;
  /** Admin-provided audit note describing the resolution. */
  resolutionNotes?: string;
  /** Timestamp fields provided by Mongoose. */
  createdAt: Date;
  updatedAt: Date;
  /** Collection of on‑chain transaction hashes. */
  transactions: IEscrowTransaction[];
  /** Virtuals */
  readonly isFundsLocked: boolean;
  readonly isSettled: boolean;
}

const EscrowTransactionSchema = new Schema<IEscrowTransaction>(
  {
    hash: { type: String, required: true, trim: true },
    type: { type: String, enum: ['fund', 'release', 'refund'], required: true },
    ledger: { type: Number },
    recordedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

// Shared defaults/validation for both lifecycle status fields.
const LOCK_STATUS_VALUES = Object.values(EscrowLockStatus);

const EscrowSchema = new Schema<IEscrow>(
  {
    delivery: {
      type: Schema.Types.ObjectId,
      ref: 'Delivery',
      required: true,
      unique: true,
      index: true,
    },
    status: {
      type: String,
      enum: Object.values(EscrowStatus),
      default: EscrowStatus.PENDING,
      required: true,
      index: true,
    },
    // Legacy lock-state alias (kept in sync by the service layer).
    lockStatus: {
      type: String,
      enum: LOCK_STATUS_VALUES,
      default: EscrowLockStatus.PENDING,
      index: true,
    },
    amount: { type: Number, required: true, min: 0 },
    // Both `assetCode` and its legacy alias `asset` are optional at the schema
    // level so the legacy (asset/fundedBy/lockStatus) and new
    // (assetCode/payerAddress/status) write paths can both create escrows.
    assetCode: { type: String, trim: true, uppercase: true, maxlength: 12 },
    asset: { type: String, trim: true },
    assetIssuer: { type: String, trim: true },
    // Unique: one on-chain escrow contract backs at most one escrow record.
    contractId: { type: String, trim: true, unique: true, sparse: true },
    payerAddress: { type: String, trim: true },
    fundedBy: { type: String, trim: true },
    payeeAddress: { type: String, trim: true },
    lockTransactionHash: { type: String, trim: true },
    releaseTransactionHash: { type: String, trim: true },
    refundTransactionHash: { type: String, trim: true },
    lockedAt: { type: Date },
    releasedAt: { type: Date },
    refundedAt: { type: Date },
    lastSyncedLedger: { type: Number, min: 0 },
    balanceVerification: {
      type: new Schema<IEscrowBalanceVerification>(
        {
          state: { type: String, enum: ['match', 'mismatch', 'unavailable'], required: true },
          checkedAt: { type: Date, required: true, default: Date.now },
          localAmount: { type: Number, required: true },
          onChainBalance: { type: String, default: null },
          localBalance: { type: String, default: null },
          assetCode: { type: String, required: true, trim: true },
          reason: { type: String, default: null },
        },
        { _id: false },
      ),
      default: undefined,
    },
    disputeReason: { type: String, trim: true },
    expiresAt: { type: Date, index: true },
    expiredAt: { type: Date },
    flaggedAt: { type: Date },
    flaggedLedger: { type: Number, min: 0 },
    resolvedAt: { type: Date },
    resolvedBy: { type: String, trim: true },
    resolutionNotes: { type: String, trim: true },
    transactions: { type: [EscrowTransactionSchema], default: [] },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform(_doc, ret: Record<string, unknown>) {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
    toObject: { virtuals: true },
  },
);

// Virtuals
EscrowSchema.virtual('isFundsLocked').get(function (this: IEscrow) {
  return FUNDS_HELD_STATUSES.has(this.status) || this.lockStatus === EscrowLockStatus.LOCKED;
});
EscrowSchema.virtual('isSettled').get(function (this: IEscrow) {
  return (
    TERMINAL_STATUSES.has(this.status) ||
    this.lockStatus === EscrowLockStatus.RELEASED ||
    this.lockStatus === EscrowLockStatus.REFUNDED
  );
});

// A given on-chain transaction hash must only ever be recorded once across
// all escrows, preventing duplicate ingestion by the indexer.
EscrowSchema.index({ 'transactions.hash': 1 }, { unique: true, sparse: true });
EscrowSchema.index({ schemaVersion: 1, needsReverify: 1 });

const Escrow: Model<IEscrow> =
  (mongoose.models.Escrow as Model<IEscrow>) || mongoose.model<IEscrow>('Escrow', EscrowSchema);

export default Escrow;
export { Escrow };
