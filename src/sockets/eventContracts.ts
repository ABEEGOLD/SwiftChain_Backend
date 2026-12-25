import { z } from 'zod';
import logger from '../config/logger';
import {
  EventFamily,
  escrowFundedPayloadSchema,
  escrowResolutionPayloadSchema,
  deliveryCreatedPayloadSchema,
  deliveryStatusUpdatedPayloadSchema,
  disputeOpenedPayloadSchema,
  disputeResolvedPayloadSchema,
  reputationPayloadSchema,
} from '../validators/eventSchemas';

/**
 * Current version of the WebSocket on-chain event contract.
 * Increment on breaking schema changes.
 */
export const SOCKET_EVENT_CONTRACT_VERSION = 1 as const;
export const SUPPORTED_CONTRACT_VERSIONS = [1, 2] as const;
export type SupportedContractVersion = (typeof SUPPORTED_CONTRACT_VERSIONS)[number];

/**
 * Canonical Socket.IO event names for streamed on-chain contract events.
 */
export enum ContractSocketEventName {
  CONTRACT_EVENT = 'contract_event',
  CONTRACT_EVENT_UPDATED = 'contract_event_updated',
}

/**
 * Supported event families for streamed on-chain contract events.
 */
export const EVENT_FAMILIES = ['escrow', 'delivery', 'dispute', 'reputation'] as const;
export type ContractEventFamily = EventFamily;

/**
 * Confirmation verdict for a streamed on-chain event.
 */
export type ConfirmationVerdict = 'pending' | 'confirmed';

export const confirmationVerdictSchema = z.enum(['pending', 'confirmed']);

/**
 * On-chain proof context attached to every streamed contract event.
 */
export const eventProofContextSchema = z.object({
  ledger: z.number().int().min(0),
  txHash: z.string().trim().min(1),
  contractId: z.string().trim().min(1).optional(),
  timestamp: z.number().finite().min(0).optional(),
});

export type EventProofContext = z.infer<typeof eventProofContextSchema>;

/**
 * Confirmation-count metadata attached to every streamed contract event.
 */
export const eventConfirmationMetadataSchema = z.object({
  confirmations: z.number().int().min(0),
  requiredConfirmations: z.number().int().min(1),
  verdict: confirmationVerdictSchema,
});

export type EventConfirmationMetadata = z.infer<typeof eventConfirmationMetadataSchema>;

const nonEmptyId = z.string().trim().min(1);
const isoDatetimeString = z.string().datetime({ offset: true }).or(z.string().trim().min(1));

/**
 * Shared envelope fields present on every `contract_event` frame.
 */
const baseContractEventSchema = z.object({
  version: z.literal(SOCKET_EVENT_CONTRACT_VERSION),
  eventId: nonEmptyId,
  eventName: nonEmptyId,
  deliveryId: nonEmptyId.optional(),
  fleetId: nonEmptyId.optional(),
  driverAddress: nonEmptyId.optional(),
  occurredAt: isoDatetimeString,
  proof: eventProofContextSchema,
  confirmation: eventConfirmationMetadataSchema,
});

// ─── Family-specific payload schemas ──────────────────────────────────────────

export const escrowContractPayloadSchema = z.union([
  escrowFundedPayloadSchema,
  escrowResolutionPayloadSchema,
]);

export const deliveryContractPayloadSchema = z.union([
  deliveryCreatedPayloadSchema,
  deliveryStatusUpdatedPayloadSchema,
]);

export const disputeContractPayloadSchema = z.union([
  disputeOpenedPayloadSchema,
  disputeResolvedPayloadSchema,
]);

export const reputationContractPayloadSchema = reputationPayloadSchema;

// ─── Family-discriminated `contract_event` schemas ────────────────────────────

export const escrowContractEventSchema = baseContractEventSchema.extend({
  family: z.literal('escrow'),
  eventName: z.enum(['escrow_funded', 'escrow_released', 'escrow_refunded']),
  payload: escrowContractPayloadSchema,
});

export const deliveryContractEventSchema = baseContractEventSchema.extend({
  family: z.literal('delivery'),
  eventName: z.enum(['delivery_created', 'delivery_status_updated']),
  payload: deliveryContractPayloadSchema,
});

export const disputeContractEventSchema = baseContractEventSchema.extend({
  family: z.literal('dispute'),
  eventName: z.enum(['dispute_opened', 'dispute_resolved']),
  payload: disputeContractPayloadSchema,
});

export const reputationContractEventSchema = baseContractEventSchema.extend({
  family: z.literal('reputation'),
  eventName: z.enum(['reputation_increased', 'reputation_slashed']),
  payload: reputationContractPayloadSchema,
});

/**
 * Discriminated union schema for the `contract_event` WebSocket frame.
 */
export const contractEventFrameSchema = z.discriminatedUnion('family', [
  escrowContractEventSchema,
  deliveryContractEventSchema,
  disputeContractEventSchema,
  reputationContractEventSchema,
]);

export type ContractEventFrame = z.infer<typeof contractEventFrameSchema>;
export type EscrowContractEventFrame = z.infer<typeof escrowContractEventSchema>;
export type DeliveryContractEventFrame = z.infer<typeof deliveryContractEventSchema>;
export type DisputeContractEventFrame = z.infer<typeof disputeContractEventSchema>;
export type ReputationContractEventFrame = z.infer<typeof reputationContractEventSchema>;

/**
 * Schema for `contract_event_updated` frames emitted when an event's
 * confirmation count or finality verdict changes.
 */
export const contractEventUpdatedFrameSchema = z.object({
  version: z.literal(SOCKET_EVENT_CONTRACT_VERSION),
  eventId: nonEmptyId,
  family: z.enum(EVENT_FAMILIES),
  eventName: nonEmptyId,
  deliveryId: nonEmptyId.optional(),
  proof: eventProofContextSchema,
  confirmation: eventConfirmationMetadataSchema,
  updatedAt: isoDatetimeString,
});

export type ContractEventUpdatedFrame = z.infer<typeof contractEventUpdatedFrameSchema>;

/**
 * Map of socket event names to their Zod validation schemas.
 */
export const socketEventContractSchemas = {
  [ContractSocketEventName.CONTRACT_EVENT]: contractEventFrameSchema,
  [ContractSocketEventName.CONTRACT_EVENT_UPDATED]: contractEventUpdatedFrameSchema,
} as const;

export type ContractSocketPayloadMap = {
  [ContractSocketEventName.CONTRACT_EVENT]: ContractEventFrame;
  [ContractSocketEventName.CONTRACT_EVENT_UPDATED]: ContractEventUpdatedFrame;
};

export interface FrameValidationSuccess<T> {
  success: true;
  data: T;
}

export interface FrameValidationFailure {
  success: false;
  issues: Array<{ field: string; message: string; code: string }>;
}

export type FrameValidationResult<T> = FrameValidationSuccess<T> | FrameValidationFailure;

/**
 * Validate a socket event frame against its registered contract schema before
 * emission. Logs a structured warning when validation fails.
 */
export function validateContractSocketFrame<E extends ContractSocketEventName>(
  eventName: E,
  frame: unknown,
): FrameValidationResult<ContractSocketPayloadMap[E]> {
  const schema = socketEventContractSchemas[eventName];
  const parsed = schema.safeParse(frame);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      field: issue.path.map(String).join('.'),
      message: issue.message,
      code: issue.code,
    }));
    logger.warn(`[EventContracts] Rejected non-conforming ${eventName} frame`, {
      eventName,
      issues,
    });
    return { success: false, issues };
  }

  return {
    success: true,
    data: parsed.data as ContractSocketPayloadMap[E],
  };
}

/**
 * Public contract descriptor exposed for clients and protocol introspection.
 */
export interface SocketEventContractDescriptor {
  version: number;
  events: Record<
    ContractSocketEventName,
    {
      name: ContractSocketEventName;
      families: readonly ContractEventFamily[];
      requiredFields: readonly string[];
    }
  >;
  eventNamesByFamily: Record<ContractEventFamily, readonly string[]>;
}

/**
 * Return the versioned socket event contract descriptor for client inspection.
 */
export function getSocketEventContracts(): SocketEventContractDescriptor {
  return {
    version: SOCKET_EVENT_CONTRACT_VERSION,
    events: {
      [ContractSocketEventName.CONTRACT_EVENT]: {
        name: ContractSocketEventName.CONTRACT_EVENT,
        families: EVENT_FAMILIES,
        requiredFields: [
          'version',
          'eventId',
          'family',
          'eventName',
          'occurredAt',
          'proof',
          'confirmation',
          'payload',
        ],
      },
      [ContractSocketEventName.CONTRACT_EVENT_UPDATED]: {
        name: ContractSocketEventName.CONTRACT_EVENT_UPDATED,
        families: EVENT_FAMILIES,
        requiredFields: [
          'version',
          'eventId',
          'family',
          'eventName',
          'proof',
          'confirmation',
          'updatedAt',
        ],
      },
    },
    eventNamesByFamily: {
      escrow: ['escrow_funded', 'escrow_released', 'escrow_refunded'],
      delivery: ['delivery_created', 'delivery_status_updated'],
      dispute: ['dispute_opened', 'dispute_resolved'],
      reputation: ['reputation_increased', 'reputation_slashed'],
    },
  };
}

/**
 * Check whether a requested contract version is supported and compatible.
 */
export function isContractVersionCompatible(version: number): version is SupportedContractVersion {
  return (SUPPORTED_CONTRACT_VERSIONS as readonly number[]).includes(version);
}

/**
 * Transition a validated v1 contract frame to a target supported version (v1 or v2)
 * while preserving wire-format compatibility. Throws if targetVersion is unsupported.
 */
export function transitionContractFrameVersion<
  T extends { version: number; eventId: string; eventName: string },
>(
  frame: T,
  targetVersion: SupportedContractVersion,
): Omit<T, 'version'> & { version: SupportedContractVersion } {
  if (!isContractVersionCompatible(frame.version)) {
    throw new Error(`Unsupported source contract version: ${frame.version}`);
  }
  if (!isContractVersionCompatible(targetVersion)) {
    throw new Error(`Unsupported target contract version: ${targetVersion}`);
  }
  return {
    ...frame,
    version: targetVersion,
  };
}
