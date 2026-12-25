import { z } from 'zod';
import { assetSchema, validateAsset } from '../services/currencyService';

const supportedAssetSchema = assetSchema.superRefine((asset, ctx) => {
  try {
    validateAsset(asset);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Unsupported asset or issuer' });
  }
});

// Location payloads consumed by DeliveryService.create (see
// src/services/delivery.service.ts CreateDeliveryInput).
const locationSchema = z
  .object({
    address: z.string().min(1).trim(),
    city: z.string().optional(),
    state: z.string().optional(),
    zipCode: z.string().optional(),
    instructions: z.string().optional(),
  })
  .passthrough();

const customerSchema = z
  .object({
    name: z.string().min(1).trim(),
    phone: z.string().min(1).trim(),
    email: z.string().email().optional(),
  })
  .passthrough();

const packageSchema = z
  .object({
    description: z.string().min(1).trim(),
    weight: z.number().positive().optional(),
    size: z.string().optional(),
    isFragile: z.boolean().optional(),
    requiresSignature: z.boolean().optional(),
  })
  .passthrough();

// Mirrors the fields DeliveryController.create actually passes to
// deliveryService.create — customer/pickup/dropoff/package + fees.
export const createDeliverySchema = z.object({
  trackingNumber: z.string().min(1).trim().optional(),
  customer: customerSchema,
  pickup: locationSchema,
  dropoff: locationSchema,
  package: packageSchema,
  deliveryFee: z.number().nonnegative().optional(),
  deliveryFeeAsset: supportedAssetSchema.optional(),
  escrowAmount: z.number().nonnegative().optional(),
  escrowAsset: supportedAssetSchema.optional(),
  notes: z.string().optional(),
});

export const updateDeliverySchema = z
  .object({
    trackingNumber: z.string().min(1).trim().optional(),
    customer: customerSchema.partial().optional(),
    pickup: locationSchema.partial().optional(),
    dropoff: locationSchema.partial().optional(),
    package: packageSchema.partial().optional(),
    deliveryFee: z.number().nonnegative().optional(),
    escrowAmount: z.number().nonnegative().optional(),
    notes: z.string().optional(),
    // No `status` (issue #381): generic update must not bypass the status
    // state machine / completion proof gate. Use PUT /deliveries/:id/status.
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Request body must not be empty' });

/**
 * Canonical delivery status vocabulary only (issue #211) — legacy values
 * (`picked_up`, `in_transit`, `delivered`) are rejected at the validation
 * boundary and again in the status controller with an explicit message.
 */
export const updateDeliveryStatusSchema = z.object({
  status: z.enum(['pending', 'funded', 'assigned', 'in_progress', 'completed', 'cancelled']),
  adminOverride: z.boolean().optional(),
  overrideReason: z.string().trim().min(1, 'overrideReason cannot be empty').optional(),
});

export const assignDriverSchema = z.object({
  driverId: z.string().min(1, 'driverId is required').trim(),
});

export const confirmReceiptSchema = z.object({
  publicKey: z.string().trim().min(56, 'A valid Stellar public key is required'),
  timestamp: z.union([z.string().trim().min(1), z.number().finite()]),
  signature: z.string().trim().min(1, 'Wallet signature is required'),
  message: z.string().min(1).optional(),
  submitOnChain: z.boolean().optional(),
});

export const bundleProofItemSchema = z.object({
  itemId: z.string().trim().min(1, 'itemId is required'),
  deliveryId: z.string().trim().min(1).optional(),
  contentHash: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'contentHash must be a 64-character hexadecimal SHA-256 hash'),
  kind: z.enum(['photo', 'handoff_qr', 'wallet_receipt', 'document']),
  label: z.string().trim().max(200).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const attestBundleSchema = z.object({
  poolId: z.string().trim().min(1).optional(),
  deliveryIds: z.array(z.string().trim().min(1)).optional(),
  items: z.array(bundleProofItemSchema).min(1, 'At least one proof item is required'),
  metadata: z.record(z.string(), z.unknown()).optional(),
  submitOnChain: z.boolean().optional(),
});
