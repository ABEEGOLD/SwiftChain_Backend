import crypto from 'crypto';
import logger from '../config/logger';
import {
  ConfirmationVerdict,
  ContractEventFamily,
  ContractEventFrame,
  ContractEventUpdatedFrame,
  ContractSocketEventName,
  EventProofContext,
  SOCKET_EVENT_CONTRACT_VERSION,
  validateContractSocketFrame,
} from '../sockets/eventContracts';

export const DEFAULT_REQUIRED_CONFIRMATIONS = 2;

export interface PublishContractEventInput {
  /** Optional deterministic event id; computed from proof + eventName when omitted. */
  eventId?: string;
  family: ContractEventFamily;
  eventName: string;
  deliveryId?: string;
  fleetId?: string;
  driverAddress?: string;
  occurredAt?: string;
  proof: EventProofContext;
  payload: Record<string, unknown>;
  /** Optional current chain tip ledger used to compute initial confirmations. */
  latestLedger?: number;
}

export interface EventFeedEmitter {
  emitContractEvent: (frame: ContractEventFrame) => void;
  emitContractEventUpdated: (frame: ContractEventUpdatedFrame) => void;
}

interface TrackedEventState {
  eventId: string;
  family: ContractEventFamily;
  eventName: string;
  deliveryId?: string;
  proof: EventProofContext;
  confirmations: number;
  requiredConfirmations: number;
  verdict: ConfirmationVerdict;
}

export interface EventFeedServiceOptions {
  requiredConfirmations?: number;
  emitter?: EventFeedEmitter;
}

/**
 * Derive a stable, deterministic event identifier for client deduplication.
 */
export function buildStableEventId(
  eventName: string,
  proof: Pick<EventProofContext, 'ledger' | 'txHash' | 'contractId'>,
): string {
  const raw = `${proof.contractId ?? ''}:${proof.txHash}:${eventName}:${proof.ledger}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

/**
 * Service layer managing the live on-chain event feed and confirmation-count
 * transitions (`pending` -> `confirmed`).
 *
 * Tracks observed events by stable `eventId`, computes confirmation counts
 * relative to the latest observed ledger, enforces ledger-sequence ordering
 * for batches, and emits validated `contract_event` / `contract_event_updated`
 * frames through the configured socket emitter.
 */
export class EventFeedService {
  private readonly requiredConfirmations: number;
  private readonly trackedEvents = new Map<string, TrackedEventState>();
  private latestLedger = 0;
  private emitter: EventFeedEmitter | null;

  constructor(options: EventFeedServiceOptions = {}) {
    const threshold = options.requiredConfirmations ?? DEFAULT_REQUIRED_CONFIRMATIONS;
    this.requiredConfirmations = Math.max(1, Math.floor(threshold));
    this.emitter = options.emitter ?? null;
  }

  /**
   * Attach or replace the transport emitter (called during Socket.IO init).
   */
  public setEmitter(emitter: EventFeedEmitter | null): void {
    this.emitter = emitter;
  }

  /**
   * Return the configured confirmation threshold required for `confirmed` verdict.
   */
  public getRequiredConfirmations(): number {
    return this.requiredConfirmations;
  }

  /**
   * Return the latest ledger sequence observed by the feed.
   */
  public getLatestLedger(): number {
    return this.latestLedger;
  }

  /**
   * Look up the tracked confirmation state for a given `eventId`.
   */
  public getTrackedEvent(eventId: string): TrackedEventState | undefined {
    const state = this.trackedEvents.get(eventId);
    return state ? { ...state } : undefined;
  }

  /**
   * Clear in-memory tracked events (useful for test isolation or shutdown).
   */
  public clear(): void {
    this.trackedEvents.clear();
    this.latestLedger = 0;
  }

  /**
   * Publish a single decoded on-chain event to the live feed.
   *
   * - Deduplicates by stable `eventId` so re-ingesting the same event does not
   *   emit duplicate `contract_event` frames.
   * - Computes `confirmations` and `verdict` (`pending` vs `confirmed`) from
   *   the ledger view.
   * - Validates the frame against the typed socket contract before emitting.
   */
  public publishEvent(input: PublishContractEventInput): ContractEventFrame | null {
    const tipLedger = Math.max(
      this.latestLedger,
      input.latestLedger ?? input.proof.ledger,
      input.proof.ledger,
    );
    this.latestLedger = tipLedger;

    const eventId = input.eventId?.trim() || buildStableEventId(input.eventName, input.proof);

    // Idempotent deduplication: if this event was already published, do not re-emit
    // `contract_event`. If its confirmation count increased, `advanceLedger` handles updates.
    if (this.trackedEvents.has(eventId)) {
      logger.debug(`[EventFeedService] Deduplicated already-streamed eventId=${eventId}`);
      return null;
    }

    const confirmations = this.computeConfirmations(input.proof.ledger, tipLedger);
    const verdict = this.computeVerdict(confirmations);

    const candidateFrame = {
      version: SOCKET_EVENT_CONTRACT_VERSION,
      eventId,
      family: input.family,
      eventName: input.eventName,
      ...(input.deliveryId ? { deliveryId: input.deliveryId } : {}),
      ...(input.fleetId ? { fleetId: input.fleetId } : {}),
      ...(input.driverAddress ? { driverAddress: input.driverAddress } : {}),
      occurredAt: input.occurredAt ?? new Date().toISOString(),
      proof: input.proof,
      confirmation: {
        confirmations,
        requiredConfirmations: this.requiredConfirmations,
        verdict,
      },
      payload: input.payload,
    };

    const validation = validateContractSocketFrame(
      ContractSocketEventName.CONTRACT_EVENT,
      candidateFrame,
    );
    if (!validation.success) {
      return null;
    }

    const validFrame = validation.data;

    this.trackedEvents.set(eventId, {
      eventId,
      family: validFrame.family,
      eventName: validFrame.eventName,
      deliveryId: validFrame.deliveryId,
      proof: validFrame.proof,
      confirmations,
      requiredConfirmations: this.requiredConfirmations,
      verdict,
    });

    if (this.emitter) {
      this.emitter.emitContractEvent(validFrame);
    } else {
      logger.debug(
        `[EventFeedService] No socket emitter configured; tracked eventId=${eventId} without broadcast`,
      );
    }

    return validFrame;
  }

  /**
   * Publish a batch of decoded events in ascending ledger order.
   */
  public publishBatch(inputs: readonly PublishContractEventInput[]): ContractEventFrame[] {
    const ordered = [...inputs].sort((a, b) => a.proof.ledger - b.proof.ledger);
    const emitted: ContractEventFrame[] = [];
    for (const item of ordered) {
      const frame = this.publishEvent(item);
      if (frame) {
        emitted.push(frame);
      }
    }
    return emitted;
  }

  /**
   * Advance the feed's ledger view and emit `contract_event_updated` frames
   * for any tracked `pending` events whose confirmation count increased.
   *
   * Once an event reaches `confirmed`, it is removed from active tracking so
   * subsequent ledger advances remain idempotent and bounded in memory.
   */
  public advanceLedger(latestLedger: number): ContractEventUpdatedFrame[] {
    if (!Number.isFinite(latestLedger) || latestLedger < 0) {
      return [];
    }

    if (latestLedger <= this.latestLedger) {
      return [];
    }
    this.latestLedger = latestLedger;

    const updates: ContractEventUpdatedFrame[] = [];

    // Sort tracked events by ledger ascending so updates preserve chain order.
    const pendingEntries = [...this.trackedEvents.values()]
      .filter((entry) => entry.verdict === 'pending')
      .sort((a, b) => a.proof.ledger - b.proof.ledger);

    for (const entry of pendingEntries) {
      const nextConfirmations = this.computeConfirmations(entry.proof.ledger, latestLedger);
      if (nextConfirmations <= entry.confirmations) {
        continue;
      }

      const nextVerdict = this.computeVerdict(nextConfirmations);
      entry.confirmations = nextConfirmations;
      entry.verdict = nextVerdict;

      const candidateUpdate = {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: entry.eventId,
        family: entry.family,
        eventName: entry.eventName,
        ...(entry.deliveryId ? { deliveryId: entry.deliveryId } : {}),
        proof: entry.proof,
        confirmation: {
          confirmations: nextConfirmations,
          requiredConfirmations: entry.requiredConfirmations,
          verdict: nextVerdict,
        },
        updatedAt: new Date().toISOString(),
      };

      const validation = validateContractSocketFrame(
        ContractSocketEventName.CONTRACT_EVENT_UPDATED,
        candidateUpdate,
      );
      if (!validation.success) {
        continue;
      }

      const validUpdate = validation.data;
      updates.push(validUpdate);

      if (this.emitter) {
        this.emitter.emitContractEventUpdated(validUpdate);
      }

      if (nextVerdict === 'confirmed') {
        this.trackedEvents.delete(entry.eventId);
      }
    }

    return updates;
  }

  private computeConfirmations(eventLedger: number, tipLedger: number): number {
    if (tipLedger < eventLedger) {
      return 0;
    }
    return tipLedger - eventLedger + 1;
  }

  private computeVerdict(confirmations: number): ConfirmationVerdict {
    return confirmations >= this.requiredConfirmations ? 'confirmed' : 'pending';
  }
}

export const eventFeedService = new EventFeedService();
export default eventFeedService;
