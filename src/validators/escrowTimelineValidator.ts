import { z } from 'zod';
import {
  ESCROW_TIMELINE_DEFAULT_LIMIT,
  ESCROW_TIMELINE_MAX_LIMIT,
} from '../services/escrowTimelineService';

/**
 * Validators for the escrow activity timeline endpoints (#350).
 *
 * Every external input is validated at the API boundary so the service layer
 * can assume well-formed identifiers and paging parameters.
 */

/**
 * Path param for `GET /api/v1/escrow/:escrowId/timeline`.
 *
 * `escrowId` may be a 24-character MongoDB ObjectId, a delivery id, or a
 * Soroban contract id (`C...`), so only generic length/charset limits are
 * enforced here; resolution happens in the repository.
 */
export const escrowTimelineParamsSchema = z.object({
  escrowId: z
    .string()
    .trim()
    .min(1, 'escrowId is required')
    .max(128, 'escrowId cannot exceed 128 characters')
    .regex(/^[A-Za-z0-9_-]+$/, 'escrowId contains invalid characters'),
});

export type EscrowTimelineParams = z.infer<typeof escrowTimelineParamsSchema>;

/** Path param for `GET /api/v1/escrow/delivery/:deliveryId/timeline`. */
export const escrowTimelineByDeliveryParamsSchema = z.object({
  deliveryId: z
    .string()
    .trim()
    .min(1, 'deliveryId is required')
    .regex(/^[a-fA-F0-9]{24}$/, 'deliveryId must be a valid MongoDB ObjectId'),
});

export type EscrowTimelineByDeliveryParams = z.infer<typeof escrowTimelineByDeliveryParamsSchema>;

/**
 * Query parameters shared by both timeline endpoints.
 *
 * `limit` arrives as a string on the query string, so it is coerced before the
 * integer and range checks run.
 */
export const escrowTimelineQuerySchema = z.object({
  limit: z.coerce
    .number({ error: 'limit must be a number' })
    .int('limit must be an integer')
    .min(1, 'limit must be at least 1')
    .max(ESCROW_TIMELINE_MAX_LIMIT, `limit cannot exceed ${ESCROW_TIMELINE_MAX_LIMIT}`)
    .optional()
    .default(ESCROW_TIMELINE_DEFAULT_LIMIT),

  cursor: z
    .string()
    .trim()
    .min(1, 'cursor cannot be empty')
    .max(256, 'cursor cannot exceed 256 characters')
    .regex(/^[A-Za-z0-9_-]+$/, 'cursor is not a valid pagination cursor')
    .optional(),

  order: z.enum(['asc', 'desc'], { error: "order must be either 'asc' or 'desc'" }).default('asc'),
});

export type EscrowTimelineQuery = z.infer<typeof escrowTimelineQuerySchema>;
