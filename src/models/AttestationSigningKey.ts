import mongoose, { Document, Model, Schema } from 'mongoose';

export interface IAttestationSigningKey extends Document {
  version: number;
  fingerprint: string;
  secret: string;
  activatedAt: Date;
  deactivatedAt?: Date;
  role: 'active' | 'previous';
  createdAt: Date;
  updatedAt: Date;
}

const AttestationSigningKeySchema = new Schema<IAttestationSigningKey>(
  {
    version: { type: Number, required: true, min: 1, unique: true },
    fingerprint: { type: String, required: true, unique: true, index: true },
    secret: { type: String, required: true, select: false },
    activatedAt: { type: Date, required: true, default: Date.now },
    deactivatedAt: Date,
    role: { type: String, enum: ['active', 'previous'], required: true, index: true },
  },
  { timestamps: true },
);

const AttestationSigningKey: Model<IAttestationSigningKey> =
  (mongoose.models.AttestationSigningKey as Model<IAttestationSigningKey>) ||
  mongoose.model<IAttestationSigningKey>('AttestationSigningKey', AttestationSigningKeySchema);

export default AttestationSigningKey;
