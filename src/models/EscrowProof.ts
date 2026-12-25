import mongoose, { Document, Model, Schema, Types } from 'mongoose';

export type EscrowProofState = 'active' | 'expired' | 'purged';

export interface IEscrowProof extends Document {
  escrow: Types.ObjectId;
  network: string;
  ledger: number | null;
  payload: Record<string, unknown>;
  state: EscrowProofState;
  expiresAt: Date;
  retainedUntil: Date;
  expiredAt?: Date;
  purgedAt?: Date;
  disputeProtected: boolean;
  auditProtected: boolean;
  publicTokenDigest?: string;
  createdAt: Date;
  updatedAt: Date;
}

const EscrowProofSchema = new Schema<IEscrowProof>(
  {
    escrow: { type: Schema.Types.ObjectId, ref: 'Escrow', required: true, index: true },
    network: { type: String, required: true, trim: true, index: true },
    ledger: { type: Number, min: 0, default: null },
    payload: { type: Schema.Types.Mixed, required: true },
    state: {
      type: String,
      enum: ['active', 'expired', 'purged'],
      default: 'active',
      required: true,
      index: true,
    },
    expiresAt: { type: Date, required: true, index: true },
    retainedUntil: { type: Date, required: true, index: true },
    expiredAt: { type: Date },
    purgedAt: { type: Date },
    disputeProtected: { type: Boolean, default: false, index: true },
    auditProtected: { type: Boolean, default: false, index: true },
    publicTokenDigest: { type: String, trim: true, index: true },
  },
  { timestamps: true },
);

EscrowProofSchema.index({ retainedUntil: 1, state: 1, disputeProtected: 1, auditProtected: 1 });
EscrowProofSchema.index({ escrow: 1, network: 1, createdAt: -1 });

const EscrowProof: Model<IEscrowProof> =
  (mongoose.models.EscrowProof as Model<IEscrowProof>) ||
  mongoose.model<IEscrowProof>('EscrowProof', EscrowProofSchema);

export default EscrowProof;
