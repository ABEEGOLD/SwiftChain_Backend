import mongoose, { Document, Model, Schema, Types } from 'mongoose';
import { EscrowStatus } from './Escrow';
import { DeliveryStatus } from './Delivery';

export type ReconciliationDriftType =
  | 'none'
  | 'optimistic_release_reverted'
  | 'optimistic_refund_reverted'
  | 'optimistic_fund_reverted'
  | 'missed_chain_transition'
  | 'state_unavailable';

export type ReconciliationOutcome = 'consistent' | 'repaired' | 'flagged' | 'error';

export const RECONCILIATION_DRIFT_TYPES: readonly ReconciliationDriftType[] = [
  'none',
  'optimistic_release_reverted',
  'optimistic_refund_reverted',
  'optimistic_fund_reverted',
  'missed_chain_transition',
  'state_unavailable',
];

export const RECONCILIATION_OUTCOMES: readonly ReconciliationOutcome[] = [
  'consistent',
  'repaired',
  'flagged',
  'error',
];

export interface IReconciliationRecord extends Document {
  escrowId: Types.ObjectId;
  deliveryId: Types.ObjectId;
  contractId: string;
  driftType: ReconciliationDriftType;
  outcome: ReconciliationOutcome;
  repaired: boolean;
  localEscrowStatusBefore: EscrowStatus;
  localEscrowStatusAfter: EscrowStatus;
  localDeliveryStatusBefore?: DeliveryStatus;
  localDeliveryStatusAfter?: DeliveryStatus;
  onChainStatus: string;
  onChainBalance?: string;
  revertedTransactionHash?: string;
  reason: string;
  checkedAt: Date;
  repairedAt?: Date;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const ReconciliationRecordSchema = new Schema<IReconciliationRecord>(
  {
    escrowId: {
      type: Schema.Types.ObjectId,
      ref: 'Escrow',
      required: true,
      index: true,
    },
    deliveryId: {
      type: Schema.Types.ObjectId,
      ref: 'Delivery',
      required: true,
      index: true,
    },
    contractId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    driftType: {
      type: String,
      enum: RECONCILIATION_DRIFT_TYPES,
      required: true,
      index: true,
    },
    outcome: {
      type: String,
      enum: RECONCILIATION_OUTCOMES,
      required: true,
      index: true,
    },
    repaired: {
      type: Boolean,
      required: true,
      default: false,
    },
    localEscrowStatusBefore: {
      type: String,
      enum: Object.values(EscrowStatus),
      required: true,
    },
    localEscrowStatusAfter: {
      type: String,
      enum: Object.values(EscrowStatus),
      required: true,
    },
    localDeliveryStatusBefore: {
      type: String,
      enum: Object.values(DeliveryStatus),
    },
    localDeliveryStatusAfter: {
      type: String,
      enum: Object.values(DeliveryStatus),
    },
    onChainStatus: {
      type: String,
      required: true,
      trim: true,
    },
    onChainBalance: {
      type: String,
      trim: true,
    },
    revertedTransactionHash: {
      type: String,
      trim: true,
    },
    reason: {
      type: String,
      required: true,
      trim: true,
    },
    checkedAt: {
      type: Date,
      required: true,
      default: Date.now,
      index: true,
    },
    repairedAt: {
      type: Date,
    },
    metadata: {
      type: Schema.Types.Mixed,
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform(_doc, ret: Record<string, unknown>): Record<string, unknown> {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
    toObject: { virtuals: true },
  },
);

ReconciliationRecordSchema.index({ outcome: 1, checkedAt: -1 });
ReconciliationRecordSchema.index({ contractId: 1, checkedAt: -1 });

const ReconciliationRecord: Model<IReconciliationRecord> =
  (mongoose.models.ReconciliationRecord as Model<IReconciliationRecord>) ||
  mongoose.model<IReconciliationRecord>('ReconciliationRecord', ReconciliationRecordSchema);

export default ReconciliationRecord;
export { ReconciliationRecord };
