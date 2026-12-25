import crypto from 'crypto';
import env from '../config/env';
import logger from '../config/logger';
import EventLog from '../models/EventLog';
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
  cursorSecret?: string;
  cursorMaxAgeMs?: number;
  defaultReplayLimit?: number;
  maxReplayLimit?: number;
  replaySource?: EventReplaySource;
}

export interface FeedCursorPayload {
  ledger: number;
  eventIndex: number;
  issuedAt: number;
  connectionId?: string;
}

export interface IssuedFeedCursor {
  cursor: string;
  ledger: number;
  eventIndex: number;
}

export type CursorValidationErrorCode = 'INVALID_CURSOR' | 'FORGED_CURSOR' | 'STALE_CURSOR';

export type CursorValidationResult =
  | { valid: true; payload: FeedCursorPayload }
  | { valid: false; code: CursorValidationErrorCode; message: string };

export interface StoredReplayEvent {
  eventType: string;
  transactionHash: string;
  ledgerSequence: number;
  contractId?: string | null;
  eventData?: Record<string, unknown> | null;
  createdAt?: Date | string;
}

export interface EventReplaySource {
  fetchEventsAfter: (ledger: number, limit: number) => Promise<StoredReplayEvent[]>;
}

export interface ReplayFromCursorOptions {
  limit?: number;
  connectionId?: string;
  minRetainedLedger?: number;
  nowMs?: number;
}

export interface ReplayFromCursorResult {
  success: boolean;
  frames: ContractEventFrame[];
  nextCursor: string | null;
  hasMore: boolean;
  lastLedger: number;
  lastEventIndex: number;
  error?: {
    code: CursorValidationErrorCode;
    message: string;
  };
}

const DEFAULT_REPLAY_SOURCE: EventReplaySource = {
  async fetchEventsAfter(ledger: number, limit: number): Promise<StoredReplayEvent[]> {
    const docs = await EventLog.find({ ledgerSequence: { $gte: ledger } })
      .sort({ ledgerSequence: 1, createdAt: 1, _id: 1 })
      .limit(limit)
      .lean();
    return docs as unknown as StoredReplayEvent[];
  },
};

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
  private readonly ledgerEventCounts = new Map<number, number>();
  private readonly cursorSecret: string;
  private readonly cursorMaxAgeMs: number;
  private readonly defaultReplayLimit: number;
  private readonly maxReplayLimit: number;
  private readonly replaySource: EventReplaySource;
  private latestLedger = 0;
  private latestEventIndex = 0;
  private emitter: EventFeedEmitter | null;

  constructor(options: EventFeedServiceOptions = {}) {
    const threshold = options.requiredConfirmations ?? DEFAULT_REQUIRED_CONFIRMATIONS;
    this.requiredConfirmations = Math.max(1, Math.floor(threshold));
    this.emitter = options.emitter ?? null;
    this.cursorSecret = options.cursorSecret ?? env.JWT_SECRET;
    this.cursorMaxAgeMs = options.cursorMaxAgeMs ?? env.SOCKET_CURSOR_MAX_AGE_MS;
    this.defaultReplayLimit = options.defaultReplayLimit ?? env.SOCKET_REPLAY_DEFAULT_LIMIT;
    this.maxReplayLimit = options.maxReplayLimit ?? env.SOCKET_REPLAY_MAX_LIMIT;
    this.replaySource = options.replaySource ?? DEFAULT_REPLAY_SOURCE;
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
    this.ledgerEventCounts.clear();
    this.latestLedger = 0;
    this.latestEventIndex = 0;
  }

  /**
   * Issue an opaque, HMAC-signed cursor for the given (or latest) ledger and event index.
   */
  public issueCursor(options?: {
    ledger?: number;
    eventIndex?: number;
    connectionId?: string;
    issuedAt?: number;
  }): IssuedFeedCursor {
    const ledger = options?.ledger ?? this.latestLedger;
    const eventIndex = options?.eventIndex ?? this.latestEventIndex;
    const payload: FeedCursorPayload = {
      ledger,
      eventIndex,
      issuedAt: options?.issuedAt ?? Date.now(),
      ...(options?.connectionId ? { connectionId: options.connectionId } : {}),
    };

    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = this.signCursorPayload(encoded);
    return {
      cursor: `${encoded}.${sig}`,
      ledger,
      eventIndex,
    };
  }

  /**
   * Decode and verify an opaque feed cursor, rejecting malformed, forged, or stale cursors.
   */
  public validateCursor(
    cursor: string,
    options?: { minRetainedLedger?: number; nowMs?: number },
  ): CursorValidationResult {
    if (typeof cursor !== 'string' || !cursor.includes('.')) {
      return {
        valid: false,
        code: 'INVALID_CURSOR',
        message: 'Cursor is missing or malformed',
      };
    }

    const parts = cursor.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return {
        valid: false,
        code: 'INVALID_CURSOR',
        message: 'Cursor format is invalid',
      };
    }

    const [encoded, providedSig] = parts;
    const expectedSig = this.signCursorPayload(encoded);

    const providedBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return {
        valid: false,
        code: 'FORGED_CURSOR',
        message: 'Cursor signature verification failed',
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return {
        valid: false,
        code: 'INVALID_CURSOR',
        message: 'Cursor payload could not be decoded',
      };
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        valid: false,
        code: 'INVALID_CURSOR',
        message: 'Cursor payload is invalid',
      };
    }

    const candidate = parsed as Partial<FeedCursorPayload>;
    if (
      typeof candidate.ledger !== 'number' ||
      !Number.isInteger(candidate.ledger) ||
      candidate.ledger < 0 ||
      typeof candidate.eventIndex !== 'number' ||
      !Number.isInteger(candidate.eventIndex) ||
      candidate.eventIndex < 0 ||
      typeof candidate.issuedAt !== 'number' ||
      !Number.isFinite(candidate.issuedAt)
    ) {
      return {
        valid: false,
        code: 'INVALID_CURSOR',
        message: 'Cursor contains invalid position fields',
      };
    }

    const nowMs = options?.nowMs ?? Date.now();
    if (nowMs - candidate.issuedAt > this.cursorMaxAgeMs) {
      return {
        valid: false,
        code: 'STALE_CURSOR',
        message: 'Cursor has expired and is too stale to replay',
      };
    }

    if (
      typeof options?.minRetainedLedger === 'number' &&
      candidate.ledger < options.minRetainedLedger
    ) {
      return {
        valid: false,
        code: 'STALE_CURSOR',
        message: `Cursor ledger ${candidate.ledger} predates minimum retained ledger ${options.minRetainedLedger}`,
      };
    }

    return {
      valid: true,
      payload: {
        ledger: candidate.ledger,
        eventIndex: candidate.eventIndex,
        issuedAt: candidate.issuedAt,
        ...(candidate.connectionId ? { connectionId: candidate.connectionId } : {}),
      },
    };
  }

  /**
   * Replay missed on-chain events after the given cursor in ascending
   * (ledger, eventIndex) order with bounded pagination.
   */
  public async replayFromCursor(
    cursor: string,
    options: ReplayFromCursorOptions = {},
  ): Promise<ReplayFromCursorResult> {
    const validation = this.validateCursor(cursor, {
      minRetainedLedger: options.minRetainedLedger,
      nowMs: options.nowMs,
    });

    if (!validation.valid) {
      return {
        success: false,
        frames: [],
        nextCursor: null,
        hasMore: false,
        lastLedger: 0,
        lastEventIndex: 0,
        error: {
          code: validation.code,
          message: validation.message,
        },
      };
    }

    const { ledger: cursorLedger, eventIndex: cursorEventIndex } = validation.payload;
    const requestedLimit = options.limit ?? this.defaultReplayLimit;
    const pageLimit = Math.min(this.maxReplayLimit, Math.max(1, Math.floor(requestedLimit)));

    // Fetch enough records from cursorLedger onward to skip <= cursorEventIndex on cursorLedger
    // and determine if more pages exist.
    const fetchWindow = pageLimit + cursorEventIndex + 1;
    const rawEvents = await this.replaySource.fetchEventsAfter(cursorLedger, fetchWindow);

    const ordered = [...rawEvents].sort((a, b) => a.ledgerSequence - b.ledgerSequence);

    // Assign deterministic per-ledger eventIndex (1-based) and filter strictly after cursor
    const perLedgerIndex = new Map<number, number>();
    const afterCursor: Array<{ record: StoredReplayEvent; eventIndex: number }> = [];

    for (const record of ordered) {
      const idx = (perLedgerIndex.get(record.ledgerSequence) ?? 0) + 1;
      perLedgerIndex.set(record.ledgerSequence, idx);

      if (
        record.ledgerSequence > cursorLedger ||
        (record.ledgerSequence === cursorLedger && idx > cursorEventIndex)
      ) {
        afterCursor.push({ record, eventIndex: idx });
      }
    }

    const hasMore = afterCursor.length > pageLimit;
    const pageItems = afterCursor.slice(0, pageLimit);

    const frames: ContractEventFrame[] = [];
    let lastLedger = cursorLedger;
    let lastEventIndex = cursorEventIndex;

    for (const item of pageItems) {
      const frame = this.toContractEventFrame(item.record);
      lastLedger = item.record.ledgerSequence;
      lastEventIndex = item.eventIndex;
      if (frame) {
        frames.push(frame);
      }
    }

    const nextCursor = this.issueCursor({
      ledger: lastLedger,
      eventIndex: lastEventIndex,
      connectionId: options.connectionId,
      issuedAt: options.nowMs,
    }).cursor;

    return {
      success: true,
      frames,
      nextCursor,
      hasMore,
      lastLedger,
      lastEventIndex,
    };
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

    const nextIndex = (this.ledgerEventCounts.get(input.proof.ledger) ?? 0) + 1;
    this.ledgerEventCounts.set(input.proof.ledger, nextIndex);
    if (input.proof.ledger >= this.latestLedger) {
      this.latestEventIndex = nextIndex;
    }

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

  private signCursorPayload(encodedPayload: string): string {
    return crypto
      .createHmac('sha256', this.cursorSecret)
      .update(encodedPayload)
      .digest('base64url');
  }

  private toContractEventFrame(record: StoredReplayEvent): ContractEventFrame | null {
    const data = record.eventData ?? {};
    const family = record.eventType as ContractEventFamily;
    const eventName =
      typeof data.eventName === 'string'
        ? data.eventName
        : typeof data.topic === 'string'
          ? data.topic
          : record.eventType;

    const proof: EventProofContext = {
      ledger: record.ledgerSequence,
      txHash: record.transactionHash,
      ...(record.contractId ? { contractId: record.contractId } : {}),
    };

    const tipLedger = Math.max(this.latestLedger, record.ledgerSequence);
    const confirmations = this.computeConfirmations(record.ledgerSequence, tipLedger);
    const verdict = this.computeVerdict(confirmations);

    const candidateFrame = {
      version: SOCKET_EVENT_CONTRACT_VERSION,
      eventId: buildStableEventId(eventName, proof),
      family,
      eventName,
      ...(typeof data.deliveryId === 'string' ? { deliveryId: data.deliveryId } : {}),
      ...(typeof data.fleetId === 'string' ? { fleetId: data.fleetId } : {}),
      ...(typeof data.driverAddress === 'string' ? { driverAddress: data.driverAddress } : {}),
      occurredAt:
        record.createdAt instanceof Date
          ? record.createdAt.toISOString()
          : typeof record.createdAt === 'string'
            ? record.createdAt
            : new Date().toISOString(),
      proof,
      confirmation: {
        confirmations,
        requiredConfirmations: this.requiredConfirmations,
        verdict,
      },
      payload:
        data.payload && typeof data.payload === 'object'
          ? (data.payload as Record<string, unknown>)
          : data,
    };

    const validation = validateContractSocketFrame(
      ContractSocketEventName.CONTRACT_EVENT,
      candidateFrame,
    );
    return validation.success ? validation.data : null;
  }
}

export const eventFeedService = new EventFeedService();
export default eventFeedService;
