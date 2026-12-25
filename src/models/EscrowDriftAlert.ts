import mongoose, { Document, Model, Schema, Types } from 'mongoose';

export type EscrowDriftType = 'balance' | 'status' | 'missing';

export interface IEscrowDriftAlert extends Document {
  escrow: Types.ObjectId;
  driftType: EscrowDriftType;
  delta?: number;
  offChainSnapshot: Record<string, unknown>;
  onChainSnapshot: Record<string, unknown>;
  resolved: boolean;
  resolvedAt?: Date;
  detectedAt: Date;
  resolutionDurationMs?: number;
  createdAt: Date;
  updatedAt: Date;
}

const EscrowDriftAlertSchema = new Schema<IEscrowDriftAlert>(
  {
    escrow: { type: Schema.Types.ObjectId, ref: 'Escrow', required: true, index: true },
    driftType: { type: String, enum: ['balance', 'status', 'missing'], required: true },
    delta: { type: Number },
    offChainSnapshot: { type: Schema.Types.Mixed, required: true },
    onChainSnapshot: { type: Schema.Types.Mixed, required: true },
    resolved: { type: Boolean, default: false, index: true },
    resolvedAt: { type: Date },
    detectedAt: { type: Date, default: Date.now, required: true },
    resolutionDurationMs: { type: Number, min: 0 },
  },
  { timestamps: true },
);

EscrowDriftAlertSchema.index(
  { escrow: 1, driftType: 1, resolved: 1 },
  { unique: true, partialFilterExpression: { resolved: false } },
);

const EscrowDriftAlert: Model<IEscrowDriftAlert> =
  (mongoose.models.EscrowDriftAlert as Model<IEscrowDriftAlert>) ||
  mongoose.model<IEscrowDriftAlert>('EscrowDriftAlert', EscrowDriftAlertSchema);

export default EscrowDriftAlert;
