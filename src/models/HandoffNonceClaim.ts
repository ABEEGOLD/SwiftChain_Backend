import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * One-time claim / revocation record for a handoff QR token nonce (#377).
 * The unique index on `nonceHash` is the Mongo fallback atomic claim:
 * exactly one insert wins, every replay hits the duplicate-key error.
 */
export interface IHandoffNonceClaim extends Document {
  nonceHash: string;
  tokenHash: string;
  deliveryId: string;
  state: 'claimed' | 'revoked';
  device?: string;
  ip?: string;
  claimedAt: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const HandoffNonceClaimSchema = new Schema<IHandoffNonceClaim>(
  {
    nonceHash: { type: String, required: true, unique: true, index: true },
    tokenHash: { type: String, required: true, index: true },
    deliveryId: { type: String, required: true, index: true },
    state: { type: String, enum: ['claimed', 'revoked'], required: true },
    device: { type: String, maxlength: 512 },
    ip: { type: String, maxlength: 64 },
    claimedAt: { type: Date, default: Date.now },
    // TTL: claim records only need to outlive the token itself.
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  },
  { timestamps: true },
);

const HandoffNonceClaim: Model<IHandoffNonceClaim> =
  (mongoose.models.HandoffNonceClaim as Model<IHandoffNonceClaim>) ||
  mongoose.model<IHandoffNonceClaim>('HandoffNonceClaim', HandoffNonceClaimSchema);

export default HandoffNonceClaim;
