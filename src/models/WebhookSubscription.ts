/**
 * WebhookSubscription.ts
 *
 * A merchant-registered endpoint that receives HTTP POST callbacks when a
 * delivery they own changes state. One merchant may register several
 * endpoints (e.g. staging + production); each row is independent.
 *
 * The signing `secret` is generated server-side and never returned again
 * after creation/rotation — callers verify the `X-SwiftChain-Signature`
 * header against it (see `services/webhookService.ts#verifySignature`).
 */

import mongoose, { Schema, Document, Model, Types } from 'mongoose';

/** Delivery and escrow lifecycle events a merchant can subscribe to. */
export enum WebhookEvent {
  DELIVERY_PENDING = 'delivery.pending',
  DELIVERY_FUNDED = 'delivery.funded',
  DELIVERY_ASSIGNED = 'delivery.assigned',
  DELIVERY_IN_PROGRESS = 'delivery.in_progress',
  DELIVERY_COMPLETED = 'delivery.completed',
  DELIVERY_CANCELLED = 'delivery.cancelled',
  HANDOFF_VERIFIED = 'handoff.verified',
  HANDOFF_FAILED = 'handoff.failed',
  DELIVERY_BATCH = 'delivery.batch',
  ESCROW_VERIFIED = 'escrow.verified',
  ESCROW_DRIFT_DETECTED = 'escrow.drift_detected',
  ESCROW_PROOF_EXPIRED = 'escrow.proof_expired',
}

export interface IWebhookSubscription extends Document {
  /** Owning merchant (the delivery's `sender`). */
  merchantId: Types.ObjectId;
  /** HTTPS endpoint the merchant's server exposes for callbacks. */
  url: string;
  /** HMAC-SHA256 signing secret. Excluded from queries unless explicitly selected. */
  secret: string;
  /** Events this endpoint wants to receive. */
  events: WebhookEvent[];
  /** Whether to batch multiple delivery events into a single delivery.batch request. */
  allowBatch: boolean;
  /** Toggle without deleting the registration. */
  isActive: boolean;
  description?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface IWebhookSubscriptionModel extends Model<IWebhookSubscription> {}

const WebhookSubscriptionSchema = new Schema<IWebhookSubscription>(
  {
    merchantId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    url: { type: String, required: true, trim: true },
    secret: { type: String, required: true, select: false },
    events: {
      type: [String],
      enum: Object.values(WebhookEvent),
      required: true,
      validate: {
        validator: (value: WebhookEvent[]): boolean => Array.isArray(value) && value.length > 0,
        message: 'At least one event must be selected.',
      },
    },
    allowBatch: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    description: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true },
);

// Dispatch lookup: active subscriptions for a merchant, filtered by event.
WebhookSubscriptionSchema.index({ merchantId: 1, isActive: 1 });

export const WebhookSubscription = mongoose.model<IWebhookSubscription, IWebhookSubscriptionModel>(
  'WebhookSubscription',
  WebhookSubscriptionSchema,
);

export default WebhookSubscription;
