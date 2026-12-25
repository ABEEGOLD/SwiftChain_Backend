import mongoose, { Document, Model, Schema, Types } from 'mongoose';

export interface IEscrowVerificationProof extends Document {
  escrow: Types.ObjectId;
  network: string;
  ledger: number;
  payload: Record<string, unknown>;
  state: 'active' | 'invalidated' | 'requires_refetch';
  invalidatedAt?: Date;
  invalidatedFromLedger?: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const EscrowVerificationProofSchema = new Schema<IEscrowVerificationProof>(
  {
    escrow: { type: Schema.Types.ObjectId, ref: 'Escrow', required: true, index: true },
    network: { type: String, required: true, trim: true, index: true },
    ledger: { type: Number, required: true, min: 0, index: true },
    payload: { type: Schema.Types.Mixed, required: true },
    state: {
      type: String,
      enum: ['active', 'invalidated', 'requires_refetch'],
      default: 'active',
      index: true,
    },
    invalidatedAt: Date,
    invalidatedFromLedger: { type: Number, min: 0 },
    expiresAt: { type: Date, required: true, index: true },
  },
  { timestamps: true },
);

EscrowVerificationProofSchema.index({ escrow: 1, network: 1, ledger: 1 }, { unique: true });

const EscrowVerificationProof: Model<IEscrowVerificationProof> =
  (mongoose.models.EscrowVerificationProof as Model<IEscrowVerificationProof>) ||
  mongoose.model<IEscrowVerificationProof>('EscrowVerificationProof', EscrowVerificationProofSchema);

export default EscrowVerificationProof;
