import mongoose, { Document, Schema } from 'mongoose';
import type { OnChainAttestationStatus } from './Delivery';

export type BundleProofItemKind = 'photo' | 'handoff_qr' | 'wallet_receipt' | 'document';

export interface IBundleProofItem {
  /** Zero-based position of the item inside the attested ordered bundle. */
  index: number;
  /** Caller-supplied unique identifier for the proof item within this bundle. */
  itemId: string;
  /** Optional delivery `_id` associated with this specific proof item. */
  deliveryId?: string;
  /** SHA-256 hex digest of the underlying proof artifact. */
  contentHash: string;
  /** Deterministic SHA-256 digest of the canonicalized item entry (including index). */
  itemDigest: string;
  kind: BundleProofItemKind;
  label?: string;
  metadata?: Record<string, unknown>;
}

export interface IBundleAttestation extends Document {
  bundleId: string;
  poolId?: string;
  deliveryIds: string[];
  schemaVersion: string;
  items: IBundleProofItem[];
  expectedItemCount: number;
  bundleHash: string;
  signature: string;
  attestedBy?: string;
  attestedAt: Date;
  metadata?: Record<string, unknown>;
  onChainStatus: OnChainAttestationStatus;
  onChainTxHash?: string;
  onChainLedger?: number;
  onChainError?: string;
  createdAt: Date;
  updatedAt: Date;
}

const BundleProofItemSchema = new Schema<IBundleProofItem>(
  {
    index: { type: Number, required: true, min: 0 },
    itemId: { type: String, required: true, trim: true },
    deliveryId: { type: String, trim: true },
    contentHash: { type: String, required: true, lowercase: true, trim: true },
    itemDigest: { type: String, required: true, lowercase: true, trim: true },
    kind: {
      type: String,
      enum: ['photo', 'handoff_qr', 'wallet_receipt', 'document'],
      required: true,
    },
    label: { type: String, trim: true },
    metadata: { type: Schema.Types.Mixed },
  },
  { _id: false },
);

const BundleAttestationSchema = new Schema<IBundleAttestation>(
  {
    bundleId: { type: String, required: true, unique: true, trim: true, index: true },
    poolId: { type: String, trim: true, index: true },
    deliveryIds: { type: [String], required: true, default: [], index: true },
    schemaVersion: { type: String, required: true, default: 'swiftchain.bundle.v1' },
    items: { type: [BundleProofItemSchema], required: true },
    expectedItemCount: { type: Number, required: true, min: 1 },
    bundleHash: { type: String, required: true, lowercase: true, trim: true },
    signature: { type: String, required: true, lowercase: true, trim: true },
    attestedBy: { type: String, trim: true },
    attestedAt: { type: Date, required: true },
    metadata: { type: Schema.Types.Mixed },
    onChainStatus: {
      type: String,
      enum: ['pending', 'submitted', 'skipped', 'failed'],
      required: true,
      default: 'pending',
    },
    onChainTxHash: { type: String, trim: true },
    onChainLedger: { type: Number },
    onChainError: { type: String },
  },
  { timestamps: true },
);

const BundleAttestation = mongoose.model<IBundleAttestation>(
  'BundleAttestation',
  BundleAttestationSchema,
);

export default BundleAttestation;
