import mongoose, { Document, Schema } from 'mongoose';

export enum DlqStatus {
  PENDING = 'pending',
  RETRIED = 'retried',
  RESOLVED = 'resolved',
}

export interface IDlqEntry extends Document {
  payload: any;
  errorReason: string;
  retryCount: number;
  status: DlqStatus;
  eventHash?: string;
  topic?: string;
  ledger?: number;
  attemptCount: number;
  enqueuedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const DlqEntrySchema: Schema = new Schema(
  {
    payload: {
      type: Schema.Types.Mixed,
      required: true,
    },
    errorReason: {
      type: String,
      required: true,
    },
    retryCount: {
      type: Number,
      default: 0,
    },
    status: {
      type: String,
      enum: Object.values(DlqStatus),
      default: DlqStatus.PENDING,
    },
    eventHash: { type: String, trim: true, index: true, sparse: true },
    topic: { type: String, trim: true, index: true },
    ledger: { type: Number, min: 0, index: true },
    attemptCount: { type: Number, default: 0, min: 0 },
    enqueuedAt: { type: Date, default: Date.now, index: true },
  },
  {
    timestamps: true,
  },
);

DlqEntrySchema.index({ eventHash: 1 }, { unique: true, sparse: true });

export const DlqEntry = mongoose.model<IDlqEntry>('DlqEntry', DlqEntrySchema);
