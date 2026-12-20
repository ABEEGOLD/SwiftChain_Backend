import mongoose, { Document, Schema } from 'mongoose';

export interface IProofShare extends Document {
  deliveryId: mongoose.Types.ObjectId;
  shareId: string;
  issuedBy: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

const ProofShareSchema = new Schema<IProofShare>(
  {
    deliveryId: { type: Schema.Types.ObjectId, ref: 'Delivery', required: true, index: true },
    shareId: { type: String, required: true, unique: true, index: true },
    issuedBy: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export default mongoose.model<IProofShare>('ProofShare', ProofShareSchema);
