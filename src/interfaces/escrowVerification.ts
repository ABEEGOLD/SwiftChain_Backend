import { z } from 'zod';
import { EscrowStatus } from '../models/Escrow';

export const ESCROW_VERIFICATION_RESPONSE_VERSION = '1.0' as const;

const isoTimestampSchema = z.string().datetime({ offset: true }).nullable();

export const escrowVerificationResponseSchema = z
  .object({
    /** Contract version of this response shape. */
    version: z.literal(ESCROW_VERIFICATION_RESPONSE_VERSION),
    network: z.string().trim().min(1).default('testnet'),
    /** Escrow lifecycle status persisted by the indexer. */
    status: z.nativeEnum(EscrowStatus),
    /** True when RPC is behind the latest persisted proof/indexer ledger. */
    stale: z.boolean(),
    /** Whether the response came from live chain state or the archived-state fallback. */
    availability: z.enum(['live', 'escrow_archived']).default('live'),
    archival: z
      .object({
        archivedAt: z.string().datetime({ offset: true }),
        restoreRequired: z.boolean(),
        explanation: z.string().min(1),
      })
      .strict()
      .nullable()
      .default(null),
    verificationSchema: z
      .object({
        schemaVersion: z.string().min(1),
        abiVersion: z.string().min(1),
        needsReverify: z.boolean(),
      })
      .strict()
      .nullable()
      .default(null),
    /** On-chain transaction evidence for the current lifecycle status. */
    proof: z
      .object({
        /** Ledger containing the most recent on-chain transaction for this escrow. */
        ledger: z.number().int().nonnegative().nullable(),
        /** Transaction hash recorded by the indexer for the current lifecycle state. */
        transactionHash: z.string().min(1).nullable(),
        /** Number of ledgers from the proof ledger through the observed latest ledger. */
        confirmationCount: z.number().int().nonnegative(),
      })
      .strict(),
    /** Persisted lifecycle times plus the time this response was verified. */
    timestamps: z
      .object({
        createdAt: z.string().datetime({ offset: true }),
        updatedAt: z.string().datetime({ offset: true }),
        lockedAt: isoTimestampSchema,
        releasedAt: isoTimestampSchema,
        refundedAt: isoTimestampSchema,
        verifiedAt: z.string().datetime({ offset: true }),
      })
      .strict(),
    /** Escrow amount and asset persisted from the indexed contract event. */
    balances: z
      .object({
        amount: z.number().finite().nonnegative(),
        assetCode: z.string().trim().min(1),
        assetIssuer: z.string().nullable(),
      })
      .strict(),
    /** HMAC attestation for a fresh proof; null when the proof is stale. */
    attestation: z
      .object({
        algorithm: z.literal('HMAC-SHA256'),
        signature: z.string().regex(/^[a-f0-9]{64}$/),
        signedAt: z.string().datetime({ offset: true }),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type EscrowVerificationResponse = z.infer<typeof escrowVerificationResponseSchema>;
export type EscrowVerificationProof = EscrowVerificationResponse['proof'];

/** Validate and serialize a response so callers cannot leak ad-hoc fields. */
export function serializeEscrowVerificationResponse(response: unknown): EscrowVerificationResponse {
  return escrowVerificationResponseSchema.parse(response);
}
