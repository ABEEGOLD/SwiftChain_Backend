import { rpc as StellarRpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { Delivery, DeliveryStatus } from '../models/Delivery';
import EventLog from '../models/EventLog';
import { deliveryRepository } from '../repositories/DeliveryRepository';
import type { ISorobanRpcClient } from '../services/providers/sorobanRpcClient';
import { defaultSorobanRpcClient } from '../services/providers/adapters';
import logger from '../config/logger';

/**
 * Soroban RPC client used by delivery event sync functions.
 * Defaults to the shared SDK adapter; tests can inject a fake via
 * {@link setDeliveryRpcClient}.
 */
let deliveryRpcClient: ISorobanRpcClient = defaultSorobanRpcClient;

/** Replace the RPC client used by delivery event handlers (test seam). */
export function setDeliveryRpcClient(client: ISorobanRpcClient): void {
  deliveryRpcClient = client;
}

/** Topic name emitted by the Soroban contract when a handoff is verified on-chain. */
export const HANDOFF_VERIFIED_EVENT_TOPIC = 'handoff_verified';

/** Parsed payload of a `handoff_verified` Soroban contract event. */
export interface HandoffVerifiedEventData {
  deliveryId: string;
  verifiedAt: Date;
  proofHash?: string;
  recipient?: string;
}

/** Result of processing one `handoff_verified` contract event. */
export type HandoffEventProcessResult =
  | { status: 'processed'; ledger: number; transactionHash: string; deliveryId: string }
  | { status: 'duplicate'; ledger: number; transactionHash: string; reason: string }
  | { status: 'ignored'; ledger: number; reason: string };

/** Summary returned after syncing a batch of `handoff_verified` events. */
export interface HandoffSyncSummary {
  latestLedger: number;
  cursor: string;
  processed: number;
  duplicates: number;
  ignored: number;
  results: HandoffEventProcessResult[];
}

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000;

const isValidObjectId = (value: string): boolean => /^[a-f0-9]{24}$/i.test(value);

/**
 * Parse a raw `handoff_verified` Soroban contract event into a validated payload.
 *
 * Expected on-chain shape:
 *   topics: [Symbol("handoff_verified"), String delivery_id]
 *   value:  Map { verified_at?: u64|i64|number, proof_hash?: String, recipient?: Address|String }
 *
 * Returns `null` when malformed so the indexer skips it without corrupting state.
 */
export function parseHandoffVerifiedEvent(
  event: StellarRpc.Api.EventResponse,
): HandoffVerifiedEventData | null {
  try {
    if (!Array.isArray(event.topic) || event.topic.length < 2) {
      return null;
    }

    const topicName = scValToNative(event.topic[0]) as unknown;
    if (topicName !== HANDOFF_VERIFIED_EVENT_TOPIC) {
      return null;
    }

    const deliveryId = scValToNative(event.topic[1]) as unknown;
    if (typeof deliveryId !== 'string' || deliveryId.trim().length === 0) {
      return null;
    }

    const rawValue = scValToNative(event.value) as unknown;
    if (rawValue === null || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
      return null;
    }
    const data = rawValue as Record<string, unknown>;

    let verifiedAt: Date;
    const rawVerifiedAt = data.verified_at;
    if (rawVerifiedAt === undefined || rawVerifiedAt === null) {
      verifiedAt = event.ledgerClosedAt ? new Date(event.ledgerClosedAt) : new Date();
    } else if (typeof rawVerifiedAt === 'bigint' || typeof rawVerifiedAt === 'number') {
      const numericTs = Number(rawVerifiedAt);
      if (!Number.isFinite(numericTs) || numericTs <= 0) {
        return null;
      }
      verifiedAt = new Date(numericTs < 1e12 ? numericTs * 1000 : numericTs);
    } else if (typeof rawVerifiedAt === 'string') {
      verifiedAt = new Date(rawVerifiedAt);
    } else {
      return null;
    }

    if (Number.isNaN(verifiedAt.getTime())) {
      return null;
    }

    const proofHash = data.proof_hash;
    if (proofHash !== undefined && typeof proofHash !== 'string') {
      return null;
    }

    const recipient = data.recipient;
    if (recipient !== undefined && typeof recipient !== 'string') {
      return null;
    }

    return {
      deliveryId: deliveryId.trim(),
      verifiedAt,
      ...(typeof proofHash === 'string' && proofHash.trim()
        ? { proofHash: proofHash.trim() }
        : {}),
      ...(typeof recipient === 'string' && recipient.trim()
        ? { recipient: recipient.trim() }
        : {}),
    };
  } catch (err) {
    logger.warn(
      `[deliveryHandlers] Failed to parse handoff_verified event id=${event.id}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

/**
 * Handle a single raw `handoff_verified` contract event idempotently:
 *  - Rejects malformed events without corrupting local state.
 *  - Deduplicates repeated events by `{ transactionHash, eventType: 'delivery' }`.
 *  - Transitions an `in_progress` delivery into the proof-verified state
 *    (`handoffTokenUsedAt` / `handoffVerifiedAt` set), making it eligible for completion.
 */
export async function handleHandoffVerifiedEvent(
  event: StellarRpc.Api.EventResponse,
  contractId: string,
): Promise<HandoffEventProcessResult> {
  const txHash = typeof event.txHash === 'string' ? event.txHash.trim() : '';
  if (!txHash) {
    return { status: 'ignored', ledger: event.ledger, reason: 'missing transaction hash' };
  }

  const parsed = parseHandoffVerifiedEvent(event);
  if (!parsed) {
    return { status: 'ignored', ledger: event.ledger, reason: 'malformed handoff_verified payload' };
  }

  const existingLog = await EventLog.findOne({
    transactionHash: txHash,
    eventType: 'delivery',
  }).lean();
  if (existingLog && existingLog.status === 'processed') {
    logger.info(
      `[deliveryHandlers] Duplicate handoff_verified event skipped txHash=${txHash}`,
    );
    return {
      status: 'duplicate',
      ledger: event.ledger,
      transactionHash: txHash,
      reason: 'event already processed',
    };
  }

  const updated = await deliveryRepository.recordHandoffEventVerification(parsed.deliveryId, {
    verifiedAt: parsed.verifiedAt,
    txHash,
    proofHash: parsed.proofHash,
    verifiedBy: parsed.recipient,
  });

  if (!updated) {
    const existingDelivery = await Delivery.findOne({
      $or: [
        ...(isValidObjectId(parsed.deliveryId) ? [{ _id: parsed.deliveryId }] : []),
        { deliveryId: parsed.deliveryId },
      ],
    })
      .select('handoffVerifiedTxHash status')
      .lean();
    if (existingDelivery?.handoffVerifiedTxHash === txHash) {
      return {
        status: 'duplicate',
        ledger: event.ledger,
        transactionHash: txHash,
        reason: 'delivery already verified by this transaction',
      };
    }

    logger.warn(
      `[deliveryHandlers] handoff_verified skipped — delivery=${parsed.deliveryId} ` +
        `not found or not eligible for handoff verification`,
    );
    return {
      status: 'ignored',
      ledger: event.ledger,
      reason: 'delivery not found or not in eligible status',
    };
  }

  try {
    await EventLog.create({
      eventType: 'delivery',
      transactionHash: txHash,
      ledgerSequence: event.ledger,
      contractId,
      eventData: {
        topic: HANDOFF_VERIFIED_EVENT_TOPIC,
        eventId: event.id,
        deliveryId: parsed.deliveryId,
        verifiedAt: parsed.verifiedAt.toISOString(),
        proofHash: parsed.proofHash ?? null,
        recipient: parsed.recipient ?? null,
      },
      processedAt: new Date(),
      status: 'processed',
    });
  } catch (err) {
    if (!isDuplicateKeyError(err)) {
      throw err;
    }
    logger.info(
      `[deliveryHandlers] Concurrent EventLog insert deduplicated for txHash=${txHash}`,
    );
  }

  logger.info(
    `[deliveryHandlers] handoff_verified processed — delivery=${parsed.deliveryId} ` +
      `txHash=${txHash} ledger=${event.ledger}`,
  );

  return {
    status: 'processed',
    ledger: event.ledger,
    transactionHash: txHash,
    deliveryId: String(updated._id),
  };
}

/**
 * Poll the Soroban RPC client for `handoff_verified` contract events starting
 * at `startLedger` and process each one idempotently.
 */
export async function syncHandoffVerifiedEvents(
  startLedger: number,
  contractId: string,
): Promise<HandoffSyncSummary> {
  if (!contractId) {
    throw new Error('Contract id is required to sync handoff_verified events.');
  }

  const response = await deliveryRpcClient.getEvents({
    startLedger,
    filters: [
      {
        type: 'contract',
        contractIds: [contractId],
        topics: [[xdr.ScVal.scvSymbol(HANDOFF_VERIFIED_EVENT_TOPIC).toXDR('base64'), '*']],
      },
    ],
  });

  const results: HandoffEventProcessResult[] = [];
  for (const event of response.events) {
    results.push(await handleHandoffVerifiedEvent(event, contractId));
  }

  const processed = results.filter((r) => r.status === 'processed').length;
  const duplicates = results.filter((r) => r.status === 'duplicate').length;
  const ignored = results.filter((r) => r.status === 'ignored').length;

  return {
    latestLedger: response.latestLedger,
    cursor: response.cursor,
    processed,
    duplicates,
    ignored,
    results,
  };
}

/**
 * Apply a `delivery_created` indexer event: stamp the on-chain contract id
 * onto the local delivery record.
 */
async function updateDeliveryOnChainCreation(
  deliveryId: string,
  contractId: string,
): Promise<unknown> {
  const updated = await Delivery.findOneAndUpdate(
    { deliveryId },
    { contractId, status: DeliveryStatus.ASSIGNED },
    { new: true, runValidators: true },
  ).lean();

  if (!updated) {
    logger.warn(
      `[deliveryHandlers] delivery_created: delivery ${deliveryId} not found locally — skipping`,
    );
    return null;
  }

  logger.info(`[deliveryHandlers] delivery ${deliveryId} linked to contract ${contractId}`);
  return updated;
}

/**
 * Apply a `delivery_status_updated` indexer event: mirror the on-chain
 * status transition onto the local delivery record.
 */
async function updateDeliveryStatus(deliveryId: string, status: string): Promise<unknown> {
  const isKnownStatus = Object.values(DeliveryStatus).includes(status as DeliveryStatus);
  if (!isKnownStatus) {
    logger.warn(
      `[deliveryHandlers] delivery_status_updated: unknown status '${status}' for delivery ${deliveryId} — skipping`,
    );
    return null;
  }

  const updated = await Delivery.findOneAndUpdate(
    { deliveryId },
    { status: status as DeliveryStatus },
    { new: true, runValidators: true },
  ).lean();

  if (!updated) {
    logger.warn(
      `[deliveryHandlers] delivery_status_updated: delivery ${deliveryId} not found locally — skipping`,
    );
    return null;
  }

  logger.info(`[deliveryHandlers] delivery ${deliveryId} status updated to ${status}`);
  return updated;
}

export class DeliveryHandlers {
  public async processDeliveryCreatedEvent(xdrPayload: string): Promise<unknown> {
    try {
      const nativeData = scValToNative(xdr.ScVal.fromXDR(xdrPayload, 'base64')) as Record<
        string,
        unknown
      >;
      const deliveryId = nativeData?.delivery_id as string | undefined;
      const contractId = nativeData?.contract_id as string | undefined;
      if (!deliveryId || !contractId) throw new Error('Missing delivery_id or contract_id');
      return await updateDeliveryOnChainCreation(deliveryId, contractId);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Error processing delivery_created event: ${errorMessage}`);
      throw error;
    }
  }

  public async processDeliveryStatusUpdatedEvent(xdrPayload: string): Promise<unknown> {
    try {
      const nativeData = scValToNative(xdr.ScVal.fromXDR(xdrPayload, 'base64')) as Record<
        string,
        unknown
      >;
      const deliveryId = nativeData?.delivery_id;
      const status = nativeData?.status;
      if (!deliveryId || !status) throw new Error('Missing delivery_id or status');
      const normalizedStatus = typeof status === 'string' ? status : String(status);
      return await updateDeliveryStatus(String(deliveryId), normalizedStatus);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Error processing delivery_status_updated event: ${errorMessage}`);
      throw error;
    }
  }
}

export const deliveryHandlers = new DeliveryHandlers();
