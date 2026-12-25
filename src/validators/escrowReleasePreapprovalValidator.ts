import { z } from 'zod';

/**
 * Validators for the escrow release pre-approval endpoints (#352).
 *
 * All external input is validated at the API boundary so the service can
 * assume well-formed identifiers, tokens and ledger values.
 */

/** Path param for `POST /api/v1/escrow/:escrowId/release/preapprove`. */
export const issuePreapprovalParamsSchema = z.object({
  escrowId: z
    .string()
    .trim()
    .min(1, 'escrowId is required')
    .max(128, 'escrowId cannot exceed 128 characters')
    .regex(/^[A-Za-z0-9_-]+$/, 'escrowId contains invalid characters'),
});

export type IssuePreapprovalParams = z.infer<typeof issuePreapprovalParamsSchema>;

/**
 * Body for `POST /api/v1/escrow/release/redeem`.
 *
 * The token is `<base64url payload>.<hex signature>`; only its shape is
 * checked here, authenticity is verified in the service.
 */
export const redeemPreapprovalBodySchema = z.object({
  token: z
    .string()
    .trim()
    .min(1, 'token is required')
    .max(1024, 'token cannot exceed 1024 characters')
    .regex(/^[A-Za-z0-9_-]+\.[a-fA-F0-9]+$/, 'token is not a valid pre-approval token'),

  transactionHash: z
    .string()
    .trim()
    .min(1, 'transactionHash is required')
    .max(256, 'transactionHash cannot exceed 256 characters'),

  ledger: z.coerce
    .number({ error: 'ledger must be a non-negative integer' })
    .int('ledger must be an integer')
    .nonnegative('ledger must be non-negative')
    .optional(),
});

export type RedeemPreapprovalBody = z.infer<typeof redeemPreapprovalBodySchema>;
