/**
 * Escrow activity timeline service (#350).
 *
 * Exposes a chronological, proof-bearing timeline of every escrow transition —
 * created, funded, disputed, expired, released, refunded, resolved — so
 * customers, drivers and admins can verify *how* an escrow reached its current
 * state rather than only seeing the state itself.
 *
 * ## Sources
 *
 * Transitions are aggregated from two independent sources and reconciled:
 *
 *  1. **Event correlation layer** (`EventCorrelation` + `EventLog`) — the
 *     authoritative on-chain record. Carries the ledger coordinates and the
 *     proof payload (`eventHash`, Soroban `eventId`, ledger close time).
 *  2. **Escrow transaction history** (`Escrow.transactions[]` and the escrow's
 *     lifecycle timestamps) — covers transitions recorded by the API before the
 *     indexer correlated them, and admin-side transitions that never emit a
 *     contract event at all (expiry flagging, admin resolution).
 *
 * Where both describe the same transition the on-chain record wins and the
 * escrow record only fills gaps, so a correlated event is never downgraded by a
 * less precise local copy.
 *
 * ## Ordering
 *
 * The canonical order is `(ledgerSequence, eventIndex)` as the issue requires.
 * `eventIndex` is not persisted anywhere in the schema, so it is derived from
 * the Soroban event id (`"<ledger>-<index>"`) recorded on the event log /
 * correlation metadata at ingest time.
 *
 * Off-chain transitions carry no ledger coordinate. Rather than dropping them
 * or pinning them to an arbitrary boundary, the timeline is built in two
 * passes: entries are first ordered by wall-clock time, then every entry
 * without a ledger inherits the ledger of the most recent on-chain event that
 * precedes it. The final sort on `(ledgerSequence, eventIndex, rank)` is
 * therefore total and deterministic, and an off-chain transition always lands
 * immediately after the on-chain event it followed in time.
 */

import { Types } from 'mongoose';
import { sorobanService } from '../blockchain/soroban.service';
import logger from '../config/logger';
import { EscrowStatus, type IEscrow, type IEscrowTransaction } from '../models/Escrow';
import type { IEventCorrelation } from '../models/EventCorrelation';
import type { IEventLog } from '../models/EventLog';
import {
  escrowTimelineRepository,
  type EscrowTimelineRepository,
} from '../repositories/EscrowTimelineRepository';

// ─── Contract ─────────────────────────────────────────────────────────────────

/**
 * Version of the timeline DTO.
 *
 * Bumped only on a breaking change to the payload shape, so clients can pin a
 * parser without depending on the API path version alone.
 */
export const ESCROW_TIMELINE_SCHEMA_VERSION = '1.0.0';

/** Hard cap on how many rows are pulled from any one collection per request. */
export const ESCROW_TIMELINE_SOURCE_LIMIT = 1_000;

/** Default and maximum page sizes for the timeline endpoint. */
export const ESCROW_TIMELINE_DEFAULT_LIMIT = 25;
export const ESCROW_TIMELINE_MAX_LIMIT = 100;

/**
 * Ledgers that must have closed on top of an event before it is reported as
 * confirmed. Stellar ledgers are final on close, so one is sufficient.
 */
export const ESCROW_TIMELINE_CONFIRMATION_THRESHOLD = 1;

/** How long a fetched network ledger height is reused across requests. */
const LATEST_LEDGER_CACHE_TTL_MS = 5_000;

/** Every escrow transition the timeline can report. */
export type EscrowTimelineTransition =
  | 'created'
  | 'funded'
  | 'disputed'
  | 'expired'
  | 'released'
  | 'refunded'
  | 'resolved';

/** Which collection a timeline entry (or one of its proof fields) came from. */
export type EscrowTimelineSource = 'event-correlation' | 'escrow-transaction' | 'escrow-record';

/** On-chain proof attached to a single transition. */
export interface EscrowTimelineProof {
  /** Ledger the event was emitted in; `null` for purely off-chain transitions. */
  ledgerSequence: number | null;
  /** Position of the event within its ledger, derived from the Soroban event id. */
  eventIndex: number | null;
  transactionHash: string | null;
  /** Content-addressed hash of the ingested event (`EventLog.eventHash`). */
  eventHash: string | null;
  /** Raw Soroban event id, e.g. `0003695383-0000000001`. */
  eventId: string | null;
  /** ISO-8601 ledger close time, when the indexer recorded one. */
  ledgerClosedAt: string | null;
  /** Ledgers closed since the event; `null` when the network height is unknown. */
  confirmations: number | null;
  /** `null` when confirmations could not be established. */
  confirmed: boolean | null;
  /** Network ledger height the confirmation count was computed against. */
  latestLedger: number | null;
  /** Which sources contributed to this transition, strongest first. */
  sources: EscrowTimelineSource[];
}

/** One transition in the timeline. */
export interface EscrowTimelineEntry {
  /** Zero-based position in the canonical ordering, stable within a response. */
  sequence: number;
  transition: EscrowTimelineTransition;
  /** When the transition happened, ISO-8601. */
  occurredAt: string | null;
  /** Soroban contract topic that produced the entry, when it came from a correlation. */
  topic: string | null;
  /** Opaque pagination cursor pointing just past this entry. */
  cursor: string;
  metadata: Record<string, unknown> | null;
  proof: EscrowTimelineProof;
}

/** Cursor-based pagination metadata. */
export interface EscrowTimelinePagination {
  limit: number;
  /** Total transitions in the canonical timeline, before paging. */
  total: number;
  /** Entries returned in this page. */
  count: number;
  hasMore: boolean;
  /** Cursor to pass as `?cursor=` for the next page; `null` on the last page. */
  nextCursor: string | null;
}

/** Versioned, paginated escrow activity timeline. */
export interface EscrowTimelineDto {
  schemaVersion: string;
  escrowId: string;
  deliveryId: string | null;
  contractId: string | null;
  status: EscrowStatus;
  order: EscrowTimelineOrder;
  /** `true` when the network ledger height was unavailable and confirmations are unknown. */
  proofDegraded: boolean;
  items: EscrowTimelineEntry[];
  pagination: EscrowTimelinePagination;
}

export type EscrowTimelineOrder = 'asc' | 'desc';

/** Query parameters accepted by {@link EscrowTimelineService.getTimeline}. */
export interface GetEscrowTimelineOptions {
  limit?: number;
  cursor?: string;
  order?: EscrowTimelineOrder;
}

// ─── Internal model ───────────────────────────────────────────────────────────

/**
 * Lifecycle rank, used only to break ties between transitions that resolve to
 * the same ledger coordinate so the output is deterministic.
 */
const TRANSITION_RANK: Readonly<Record<EscrowTimelineTransition, number>> = {
  created: 0,
  funded: 1,
  disputed: 2,
  expired: 3,
  released: 4,
  refunded: 5,
  resolved: 6,
};

/** Precedence of each source when two records describe the same transition. */
const SOURCE_PRECEDENCE: Readonly<Record<EscrowTimelineSource, number>> = {
  'event-correlation': 2,
  'escrow-transaction': 1,
  'escrow-record': 0,
};

/** Maps an escrow transaction-history entry to the transition it represents. */
const TRANSACTION_TYPE_TRANSITION: Readonly<
  Record<IEscrowTransaction['type'], EscrowTimelineTransition>
> = {
  fund: 'funded',
  release: 'released',
  refund: 'refunded',
};

/** A transition before ordering, deduplication and proof enrichment. */
export interface DraftEntry {
  transition: EscrowTimelineTransition;
  occurredAtMs: number | null;
  ledgerSequence: number | null;
  eventIndex: number | null;
  transactionHash: string | null;
  eventHash: string | null;
  eventId: string | null;
  ledgerClosedAt: string | null;
  topic: string | null;
  metadata: Record<string, unknown> | null;
  source: EscrowTimelineSource;
  sources: EscrowTimelineSource[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Derive the index of an event within its ledger from a Soroban event id.
 *
 * Event ids are `"<zero-padded ledger>-<zero-padded index>"`; the trailing
 * segment is the ordinal of the event inside that ledger. Returns `null` for
 * anything that does not parse, so ordering falls back to the lifecycle rank
 * rather than inventing a position.
 */
export function parseEventIndex(eventId: string | null | undefined): number | null {
  if (typeof eventId !== 'string') return null;
  const segments = eventId.trim().split('-');
  if (segments.length < 2) return null;
  const last = segments[segments.length - 1];
  if (!/^\d+$/.test(last)) return null;
  const parsed = Number.parseInt(last, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Map a Soroban contract topic onto the escrow transition it represents. */
export function transitionFromTopic(
  topic: string | null | undefined,
): EscrowTimelineTransition | null {
  if (typeof topic !== 'string') return null;
  const normalized = topic.trim().toLowerCase();
  if (normalized.length === 0) return null;

  // Checked before `fund` so `refunded` is never read as a funding event.
  if (normalized.includes('refund')) return 'refunded';
  if (normalized.includes('releas')) return 'released';
  if (normalized.includes('fund')) return 'funded';
  if (normalized.includes('resolv')) return 'resolved';
  if (normalized.includes('disput')) return 'disputed';
  if (normalized.includes('expir')) return 'expired';
  if (normalized.includes('creat') || normalized.includes('lock')) return 'created';
  return null;
}

/** Read a string field out of a loosely-typed metadata/eventData bag. */
function readString(bag: unknown, key: string): string | null {
  if (typeof bag !== 'object' || bag === null) return null;
  const value = (bag as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Normalise any recorded timestamp to epoch milliseconds. */
function toEpochMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Render epoch milliseconds back to ISO-8601. */
function toIso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** Encode a pagination cursor from an entry's ordering coordinates. */
function encodeCursor(entry: {
  ledgerSequence: number | null;
  eventIndex: number | null;
  sequence: number;
}): string {
  const payload = `${entry.ledgerSequence ?? ''}:${entry.eventIndex ?? ''}:${entry.sequence}`;
  return Buffer.from(payload, 'utf8').toString('base64url');
}

/**
 * Decode a pagination cursor back to the position it marks.
 *
 * Returns `null` for anything malformed; the caller surfaces that as a 400
 * rather than silently restarting from the first page.
 */
export function decodeCursor(cursor: string): { sequence: number } | null {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const segments = decoded.split(':');
    if (segments.length !== 3) return null;
    const sequence = Number.parseInt(segments[2], 10);
    if (!Number.isSafeInteger(sequence) || sequence < 0) return null;
    return { sequence };
  } catch {
    return null;
  }
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class EscrowTimelineService {
  private latestLedgerCache: { sequence: number; fetchedAt: number } | null = null;

  constructor(private readonly repository: EscrowTimelineRepository = escrowTimelineRepository) {}

  /**
   * Build the activity timeline for one escrow.
   *
   * @returns `null` when no escrow matches `escrowId`, so the controller can
   *          answer 404 without the service throwing for a routine miss.
   */
  async getTimeline(
    escrowId: string,
    options: GetEscrowTimelineOptions = {},
  ): Promise<EscrowTimelineDto | null> {
    const escrow = await this.repository.findEscrowByAnyId(escrowId);
    if (!escrow) return null;
    return this.buildTimeline(escrow, options);
  }

  /** Build the activity timeline for the escrow guarding a delivery. */
  async getTimelineByDeliveryId(
    deliveryId: string,
    options: GetEscrowTimelineOptions = {},
  ): Promise<EscrowTimelineDto | null> {
    const escrow = await this.repository.findEscrowByDeliveryId(deliveryId);
    if (!escrow) return null;
    return this.buildTimeline(escrow, options);
  }

  private async buildTimeline(
    escrow: IEscrow,
    options: GetEscrowTimelineOptions,
  ): Promise<EscrowTimelineDto> {
    const escrowObjectId = String(escrow._id);
    const contractId = escrow.contractId?.trim() || null;

    // The correlation layer derives `entityId` from the contract event, which
    // may carry either the escrow's own id or its contract id.
    const entityIds = [escrowObjectId, contractId].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );

    const correlations = await this.repository.findCorrelations(
      entityIds,
      ESCROW_TIMELINE_SOURCE_LIMIT,
    );

    const eventLogIds = correlations
      .map((correlation) => correlation.eventLogId)
      .filter((id): id is Types.ObjectId => Boolean(id));
    const txHashes = Array.from(
      new Set(correlations.map((correlation) => correlation.transactionHash)),
    );

    const eventLogs = await this.repository.findEventLogs(
      eventLogIds,
      txHashes,
      ESCROW_TIMELINE_SOURCE_LIMIT,
    );

    const drafts = [
      ...this.draftsFromCorrelations(correlations, eventLogs),
      ...this.draftsFromEscrow(escrow),
    ];

    const ordered = orderDrafts(dedupeDrafts(drafts));
    const { latestLedger, degraded } = await this.resolveLatestLedger();

    const items = ordered.map((draft, index) => this.toEntry(draft, index, latestLedger));
    const page = paginate(items, options);

    return {
      schemaVersion: ESCROW_TIMELINE_SCHEMA_VERSION,
      escrowId: escrowObjectId,
      deliveryId: escrow.delivery ? String(escrow.delivery) : null,
      contractId,
      status: escrow.status,
      order: page.order,
      proofDegraded: degraded,
      items: page.items,
      pagination: page.pagination,
    };
  }

  /** Turn correlated on-chain events into draft transitions. */
  private draftsFromCorrelations(
    correlations: readonly IEventCorrelation[],
    eventLogs: readonly IEventLog[],
  ): DraftEntry[] {
    const logsById = new Map(eventLogs.map((log) => [String(log._id), log]));
    const logsByHash = new Map(eventLogs.map((log) => [log.transactionHash, log]));

    const drafts: DraftEntry[] = [];

    for (const correlation of correlations) {
      const log =
        (correlation.eventLogId ? logsById.get(String(correlation.eventLogId)) : undefined) ??
        logsByHash.get(correlation.transactionHash);

      const topic = correlation.topic ?? null;
      const transition =
        transitionFromTopic(topic) ?? transitionFromTopic(readString(log?.eventData, 'topic'));

      if (!transition) {
        // An indexed event we cannot attribute to a lifecycle transition is not
        // dropped silently — it is logged so the topic map can be extended.
        logger.debug(
          `[EscrowTimeline] Skipping correlation with unmapped topic — ` +
            `tx=${correlation.transactionHash} topic=${topic ?? 'null'}`,
        );
        continue;
      }

      const eventId =
        readString(correlation.metadata, 'eventId') ?? readString(log?.eventData, 'eventId');
      const ledgerClosedAt =
        readString(correlation.metadata, 'ledgerClosedAt') ??
        readString(log?.eventData, 'ledgerClosedAt');

      drafts.push({
        transition,
        occurredAtMs:
          toEpochMs(ledgerClosedAt) ??
          toEpochMs(log?.indexedAt ?? null) ??
          toEpochMs(correlation.createdAt),
        ledgerSequence: correlation.ledgerSequence,
        eventIndex: parseEventIndex(eventId),
        transactionHash: correlation.transactionHash,
        eventHash: correlation.eventHash ?? log?.eventHash ?? null,
        eventId,
        ledgerClosedAt,
        topic,
        metadata: correlation.metadata ?? null,
        source: 'event-correlation',
        sources: ['event-correlation'],
      });
    }

    return drafts;
  }

  /**
   * Turn the escrow record itself into draft transitions.
   *
   * Covers creation, the recorded transaction history, and the admin-side
   * transitions (expiry, resolution) that never emit a contract event.
   */
  private draftsFromEscrow(escrow: IEscrow): DraftEntry[] {
    const drafts: DraftEntry[] = [];

    const push = (
      transition: EscrowTimelineTransition,
      occurredAt: Date | string | null | undefined,
      extra: Partial<DraftEntry> = {},
      source: EscrowTimelineSource = 'escrow-record',
    ): void => {
      const occurredAtMs = toEpochMs(occurredAt);
      if (occurredAtMs === null) return;
      drafts.push({
        transition,
        occurredAtMs,
        ledgerSequence: null,
        eventIndex: null,
        transactionHash: null,
        eventHash: null,
        eventId: null,
        ledgerClosedAt: null,
        topic: null,
        metadata: null,
        source,
        sources: [source],
        ...extra,
      });
    };

    push('created', escrow.createdAt, {
      metadata: {
        amount: escrow.amount,
        assetCode: escrow.assetCode ?? escrow.asset ?? null,
        assetIssuer: escrow.assetIssuer ?? null,
        payerAddress: escrow.payerAddress ?? escrow.fundedBy ?? null,
        payeeAddress: escrow.payeeAddress ?? null,
      },
    });

    // The recorded on-chain transaction history: the strongest local evidence,
    // since each entry carries both a hash and (usually) a ledger.
    for (const transaction of escrow.transactions ?? []) {
      const transition = TRANSACTION_TYPE_TRANSITION[transaction.type];
      if (!transition) continue;
      push(
        transition,
        transaction.recordedAt,
        {
          ledgerSequence: typeof transaction.ledger === 'number' ? transaction.ledger : null,
          transactionHash: transaction.hash?.trim() || null,
        },
        'escrow-transaction',
      );
    }

    push('funded', escrow.lockedAt, {
      transactionHash: escrow.lockTransactionHash?.trim() || null,
    });
    push('released', escrow.releasedAt, {
      transactionHash: escrow.releaseTransactionHash?.trim() || null,
    });
    push('refunded', escrow.refundedAt, {
      transactionHash: escrow.refundTransactionHash?.trim() || null,
    });

    push('expired', escrow.expiredAt ?? escrow.flaggedAt, {
      ledgerSequence: typeof escrow.flaggedLedger === 'number' ? escrow.flaggedLedger : null,
      metadata: {
        expiresAt: escrow.expiresAt ? new Date(escrow.expiresAt).toISOString() : null,
        flaggedAt: escrow.flaggedAt ? new Date(escrow.flaggedAt).toISOString() : null,
      },
    });

    push('resolved', escrow.resolvedAt, {
      metadata: {
        resolvedBy: escrow.resolvedBy ?? null,
        resolutionNotes: escrow.resolutionNotes ?? null,
      },
    });

    // The schema records no dedicated `disputedAt`, so a dispute that was never
    // correlated to a contract event can only be dated by the escrow's last
    // write. It is reported with `escrow-record` provenance so a consumer can
    // tell it apart from a ledger-backed transition.
    if (escrow.status === EscrowStatus.DISPUTED || escrow.disputeReason) {
      push('disputed', escrow.updatedAt, {
        metadata: { disputeReason: escrow.disputeReason ?? null, dated: 'approximate' },
      });
    }

    return drafts;
  }

  /** Attach the proof payload and pagination cursor to an ordered draft. */
  private toEntry(
    draft: DraftEntry,
    sequence: number,
    latestLedger: number | null,
  ): EscrowTimelineEntry {
    const confirmations =
      latestLedger !== null && draft.ledgerSequence !== null
        ? Math.max(0, latestLedger - draft.ledgerSequence)
        : null;

    return {
      sequence,
      transition: draft.transition,
      occurredAt: toIso(draft.occurredAtMs),
      topic: draft.topic,
      cursor: encodeCursor({
        ledgerSequence: draft.ledgerSequence,
        eventIndex: draft.eventIndex,
        sequence,
      }),
      metadata: draft.metadata,
      proof: {
        ledgerSequence: draft.ledgerSequence,
        eventIndex: draft.eventIndex,
        transactionHash: draft.transactionHash,
        eventHash: draft.eventHash,
        eventId: draft.eventId,
        ledgerClosedAt: draft.ledgerClosedAt,
        confirmations,
        confirmed:
          confirmations === null ? null : confirmations >= ESCROW_TIMELINE_CONFIRMATION_THRESHOLD,
        latestLedger,
        sources: draft.sources,
      },
    };
  }

  /**
   * Current network ledger height, cached briefly.
   *
   * The timeline itself is database-sourced; the network height only enriches
   * it with confirmation counts. An RPC outage therefore degrades the proof
   * payload instead of failing the request.
   */
  private async resolveLatestLedger(): Promise<{ latestLedger: number | null; degraded: boolean }> {
    const cached = this.latestLedgerCache;
    if (cached && Date.now() - cached.fetchedAt < LATEST_LEDGER_CACHE_TTL_MS) {
      return { latestLedger: cached.sequence, degraded: false };
    }

    try {
      const result = await sorobanService.getLatestLedger();
      // Resolves to a DegradedLedgerResult when the circuit breaker is open —
      // treat that as "network height unknown" rather than a number.
      if (typeof result !== 'number') {
        logger.warn('[EscrowTimeline] Soroban RPC degraded — confirmations unavailable');
        return { latestLedger: null, degraded: true };
      }
      this.latestLedgerCache = { sequence: result, fetchedAt: Date.now() };
      return { latestLedger: result, degraded: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.warn(`[EscrowTimeline] Failed to fetch latest Soroban ledger: ${message}`);
      return { latestLedger: null, degraded: true };
    }
  }

  /** Reset the cached network ledger height. Intended for tests. */
  public clearLedgerCache(): void {
    this.latestLedgerCache = null;
  }
}

// ─── Aggregation pipeline (pure functions, exported for tests) ─────────────────

/**
 * Collapse repeated reports of the same transition into one entry.
 *
 * Two drafts are the same transition when they share a transaction hash (the
 * normal case: the indexer and the API both recorded one settlement), or, for
 * transitions with no hash at all, when they share a transition type and
 * timestamp. The higher-precedence source supplies the entry and the other
 * only fills fields it left empty.
 */
export function dedupeDrafts(drafts: readonly DraftEntry[]): DraftEntry[] {
  const byKey = new Map<string, DraftEntry>();

  for (const draft of drafts) {
    const key = draft.transactionHash
      ? `${draft.transition}|tx:${draft.transactionHash.toLowerCase()}`
      : `${draft.transition}|at:${draft.occurredAtMs ?? 'unknown'}`;

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...draft, sources: [...draft.sources] });
      continue;
    }

    const incomingWins = SOURCE_PRECEDENCE[draft.source] > SOURCE_PRECEDENCE[existing.source];
    const winner = incomingWins ? draft : existing;
    const loser = incomingWins ? existing : draft;

    byKey.set(key, {
      ...winner,
      // Fill only what the stronger source does not already provide.
      occurredAtMs: winner.occurredAtMs ?? loser.occurredAtMs,
      ledgerSequence: winner.ledgerSequence ?? loser.ledgerSequence,
      eventIndex: winner.eventIndex ?? loser.eventIndex,
      transactionHash: winner.transactionHash ?? loser.transactionHash,
      eventHash: winner.eventHash ?? loser.eventHash,
      eventId: winner.eventId ?? loser.eventId,
      ledgerClosedAt: winner.ledgerClosedAt ?? loser.ledgerClosedAt,
      topic: winner.topic ?? loser.topic,
      metadata: mergeMetadata(winner.metadata, loser.metadata),
      sources: mergeSources(existing.sources, draft.sources),
    });
  }

  return collapseUnprovenDuplicates([...byKey.values()]);
}

/**
 * Fold a transition that carries no transaction hash into the ledger-backed
 * record of the same transition, when one exists.
 *
 * Some transitions are recorded on the escrow without a hash of their own — a
 * dispute, for instance, is only evidenced by `disputeReason` and the row's
 * last write. Keyed on `(transition, timestamp)` such an entry cannot match
 * the correlated on-chain event by hash, so without this pass one dispute
 * would be reported twice: once with proof and once without.
 *
 * Entries that do carry a hash are untouched, so two genuinely distinct
 * settlements of the same kind remain two entries.
 */
function collapseUnprovenDuplicates(entries: readonly DraftEntry[]): DraftEntry[] {
  const proven = entries.filter((entry) => entry.transactionHash !== null);
  if (proven.length === 0) return [...entries];

  const result: DraftEntry[] = [];

  for (const entry of entries) {
    if (entry.transactionHash !== null) {
      result.push(entry);
      continue;
    }

    const anchor = proven.find((candidate) => candidate.transition === entry.transition);
    if (!anchor) {
      result.push(entry);
      continue;
    }

    // Enrich the proven entry in place rather than dropping the weaker one
    // outright, so its metadata and provenance are not lost.
    anchor.metadata = mergeMetadata(anchor.metadata, entry.metadata);
    anchor.sources = mergeSources(anchor.sources, entry.sources);
  }

  return result;
}

function mergeMetadata(
  winner: Record<string, unknown> | null,
  loser: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!winner) return loser;
  if (!loser) return winner;
  return { ...loser, ...winner };
}

function mergeSources(
  a: readonly EscrowTimelineSource[],
  b: readonly EscrowTimelineSource[],
): EscrowTimelineSource[] {
  return Array.from(new Set([...a, ...b])).sort(
    (left, right) => SOURCE_PRECEDENCE[right] - SOURCE_PRECEDENCE[left],
  );
}

/**
 * Time used to order a draft.
 *
 * `created` is anchored to the head because it is, by definition, the first
 * transition: the escrow row can legitimately be written *after* the events
 * that reference it — an indexer backfill does exactly that — and the timeline
 * must not reorder itself on that skew. Transitions with no timestamp at all
 * sort last rather than silently jumping to the front.
 */
function effectiveTime(draft: DraftEntry): number {
  if (draft.transition === 'created') return Number.MIN_SAFE_INTEGER;
  return draft.occurredAtMs ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Put drafts into the canonical `(ledgerSequence, eventIndex)` order.
 *
 * See the module header: time-ordering first, then forward-filling the ledger
 * of off-chain transitions, makes the final comparator total — every entry has
 * a ledger coordinate by the time it is compared.
 */
export function orderDrafts(drafts: readonly DraftEntry[]): DraftEntry[] {
  const byTime = [...drafts].sort((a, b) => {
    const left = effectiveTime(a);
    const right = effectiveTime(b);
    if (left !== right) return left - right;
    return TRANSITION_RANK[a.transition] - TRANSITION_RANK[b.transition];
  });

  // Anchor below every real ledger so transitions that precede the first
  // on-chain event (notably `created`) keep their place at the head.
  let inheritedLedger = -1;
  const resolved = byTime.map((draft) => {
    if (draft.ledgerSequence !== null) {
      inheritedLedger = draft.ledgerSequence;
      return { draft, sortLedger: draft.ledgerSequence };
    }
    return { draft, sortLedger: inheritedLedger };
  });

  return resolved
    .map((item, index) => ({ ...item, index }))
    .sort((a, b) => {
      if (a.sortLedger !== b.sortLedger) return a.sortLedger - b.sortLedger;

      const leftIndex = a.draft.eventIndex ?? Number.MAX_SAFE_INTEGER;
      const rightIndex = b.draft.eventIndex ?? Number.MAX_SAFE_INTEGER;
      if (leftIndex !== rightIndex) return leftIndex - rightIndex;

      const rankDelta = TRANSITION_RANK[a.draft.transition] - TRANSITION_RANK[b.draft.transition];
      if (rankDelta !== 0) return rankDelta;

      // Preserve the time-ordered position for anything still tied.
      return a.index - b.index;
    })
    .map((item) => item.draft);
}

/** Apply cursor pagination to an already-ordered timeline. */
function paginate(
  items: readonly EscrowTimelineEntry[],
  options: GetEscrowTimelineOptions,
): {
  items: EscrowTimelineEntry[];
  pagination: EscrowTimelinePagination;
  order: EscrowTimelineOrder;
} {
  const order: EscrowTimelineOrder = options.order === 'desc' ? 'desc' : 'asc';
  const limit = Math.min(
    Math.max(1, Math.floor(options.limit ?? ESCROW_TIMELINE_DEFAULT_LIMIT)),
    ESCROW_TIMELINE_MAX_LIMIT,
  );

  const oriented = order === 'desc' ? [...items].reverse() : [...items];

  let start = 0;
  if (options.cursor) {
    const decoded = decodeCursor(options.cursor);
    if (decoded) {
      const position = oriented.findIndex((entry) => entry.sequence === decoded.sequence);
      start = position >= 0 ? position + 1 : oriented.length;
    }
  }

  const page = oriented.slice(start, start + limit);
  const hasMore = start + page.length < oriented.length;

  return {
    order,
    items: page,
    pagination: {
      limit,
      total: items.length,
      count: page.length,
      hasMore,
      nextCursor: hasMore && page.length > 0 ? page[page.length - 1].cursor : null,
    },
  };
}

export const escrowTimelineService = new EscrowTimelineService();
