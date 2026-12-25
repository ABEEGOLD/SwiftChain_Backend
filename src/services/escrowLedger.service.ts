import { Types } from 'mongoose';
import httpStatus from 'http-status-codes';
import Escrow, { IEscrow, EscrowTransactionType } from '../models/Escrow';
import EventCorrelation from '../models/EventCorrelation';
import EventLog, { IEventLog } from '../models/EventLog';
import { IndexerStatus } from '../models/IndexerStatus';
import AuditLog from '../models/AuditLog';
import { stellarConfig } from '../config/stellar';
import { AppError } from '../utils/AppError';
import logger from '../config/logger';

export const ESCROW_LEDGER_DEFAULT_LIMIT = 20;
export const ESCROW_LEDGER_MAX_LIMIT = 100;

/** One on-chain event correlated with the escrow, with its ledger details. */
export interface EscrowLedgerEvent {
  transactionHash: string;
  ledgerSequence: number;
  /** Ledgers closed since this one, counting it: `latestLedger - ledgerSequence + 1`. */
  confirmations: number;
  contractId: string;
  eventType: string;
  topic: string | null;
  eventHash: string | null;
  /** Processing status of the matching EventLog entry, or null when none was recorded. */
  status: IEventLog['status'] | null;
  eventData: Record<string, unknown> | null;
  /** When the indexer processed the event (EventLog.processedAt), if it has. */
  processedAt: Date | null;
  /** When the correlation was recorded. */
  recordedAt: Date;
}

/** A transaction the escrow itself recorded (fund, release, refund). */
export interface EscrowLedgerTransaction {
  hash: string;
  type: EscrowTransactionType;
  ledgerSequence: number | null;
  confirmations: number | null;
  recordedAt: Date;
}

export interface EscrowLedgerResult {
  escrowId: string;
  deliveryId: string;
  contractId: string | null;
  /** The last ledger the indexer has processed, or null before it has run. */
  latestLedger: number | null;
  transactions: EscrowLedgerTransaction[];
  events: EscrowLedgerEvent[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface GetEscrowLedgerInput {
  escrowId: string;
  adminId: string;
  page?: number;
  limit?: number;
}

function confirmationsFor(
  ledgerSequence: number | null | undefined,
  latest: number | null,
): number | null {
  if (latest === null || typeof ledgerSequence !== 'number') return null;
  return latest >= ledgerSequence ? latest - ledgerSequence + 1 : 0;
}

/** Every transaction hash the escrow recorded, in its history and its status fields. */
function knownTransactionHashes(escrow: IEscrow): string[] {
  const hashes = [
    ...escrow.transactions.map((tx) => tx.hash),
    escrow.lockTransactionHash,
    escrow.releaseTransactionHash,
    escrow.refundTransactionHash,
  ];
  return Array.from(
    new Set(hashes.filter((h): h is string => typeof h === 'string' && h.length > 0)),
  );
}

/**
 * Admin explorer: every on-chain transaction and event tied to one escrow, for audit and support.
 *
 * Events come from the event correlation layer, joined with the EventLog entries they point at. An
 * escrow's events are correlated under the id the contract emits, which is the escrow id or the
 * delivery id, so both are matched, along with any correlation for a transaction hash the escrow
 * recorded. Confirmations are counted against the indexer's checkpoint for the configured network.
 */
export class EscrowLedgerService {
  async getEscrowLedger(input: GetEscrowLedgerInput): Promise<EscrowLedgerResult> {
    if (!Types.ObjectId.isValid(input.escrowId)) {
      throw new AppError('Invalid escrow id.', httpStatus.BAD_REQUEST);
    }
    const page = Math.max(1, Math.floor(input.page ?? 1));
    const limit = Math.min(
      ESCROW_LEDGER_MAX_LIMIT,
      Math.max(1, Math.floor(input.limit ?? ESCROW_LEDGER_DEFAULT_LIMIT)),
    );

    const escrow = await Escrow.findById(input.escrowId);
    if (!escrow) {
      throw new AppError('Escrow not found.', httpStatus.NOT_FOUND);
    }

    const escrowId = String(escrow._id);
    const deliveryId = String(escrow.delivery);
    const txHashes = knownTransactionHashes(escrow);
    const filter = {
      $or: [
        { entityType: 'escrow', entityId: { $in: [escrowId, deliveryId] } },
        ...(txHashes.length > 0 ? [{ transactionHash: { $in: txHashes } }] : []),
      ],
    };

    const [correlations, total, checkpoint] = await Promise.all([
      EventCorrelation.find(filter)
        .sort({ ledgerSequence: 1, createdAt: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      EventCorrelation.countDocuments(filter),
      IndexerStatus.findOne({ network: stellarConfig.network }).lean(),
    ]);
    const latestLedger = checkpoint ? checkpoint.lastProcessedLedger : null;

    // The EventLog entries behind this page: by id where the correlation recorded one, otherwise
    // by transaction hash and ledger.
    const logIds = correlations
      .map((c) => c.eventLogId)
      .filter((id): id is Types.ObjectId => Boolean(id));
    const pageHashes = Array.from(new Set(correlations.map((c) => c.transactionHash)));
    const logs =
      correlations.length === 0
        ? []
        : await EventLog.find({
            $or: [{ _id: { $in: logIds } }, { transactionHash: { $in: pageHashes } }],
          }).lean();
    const logById = new Map(logs.map((log) => [String(log._id), log]));
    type LeanLog = (typeof logs)[number];
    const findLog = (c: (typeof correlations)[number]): LeanLog | null =>
      (c.eventLogId && logById.get(String(c.eventLogId))) ||
      logs.find(
        (log) =>
          log.transactionHash === c.transactionHash &&
          log.ledgerSequence === c.ledgerSequence &&
          (!c.eventHash || !log.eventHash || log.eventHash === c.eventHash),
      ) ||
      null;

    const events: EscrowLedgerEvent[] = correlations.map((c) => {
      const log = findLog(c);
      return {
        transactionHash: c.transactionHash,
        ledgerSequence: c.ledgerSequence,
        confirmations: confirmationsFor(c.ledgerSequence, latestLedger) ?? 0,
        contractId: c.contractId,
        eventType: c.eventType,
        topic: c.topic ?? null,
        eventHash: c.eventHash ?? log?.eventHash ?? null,
        status: log?.status ?? null,
        eventData: (log?.eventData as Record<string, unknown> | undefined) ?? null,
        processedAt: log?.processedAt ?? null,
        recordedAt: c.createdAt,
      };
    });

    const transactions: EscrowLedgerTransaction[] = escrow.transactions.map((tx) => ({
      hash: tx.hash,
      type: tx.type,
      ledgerSequence: typeof tx.ledger === 'number' ? tx.ledger : null,
      confirmations: confirmationsFor(tx.ledger, latestLedger),
      recordedAt: tx.recordedAt,
    }));

    await this.auditExplorerAccess(input.adminId, escrow, { page, limit, total });

    return {
      escrowId,
      deliveryId,
      contractId: escrow.contractId ?? null,
      latestLedger,
      transactions,
      events,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 0,
    };
  }

  /** Records who opened an escrow's ledger. A failed write is logged, never surfaced. */
  private async auditExplorerAccess(
    adminId: string,
    escrow: IEscrow,
    meta: Record<string, unknown>,
  ): Promise<void> {
    try {
      await AuditLog.create({
        action: 'escrow.ledger_view',
        actor: Types.ObjectId.isValid(adminId) ? new Types.ObjectId(adminId) : null,
        targetType: 'Escrow',
        targetId: escrow._id,
        description: 'Viewed the on-chain ledger of an escrow',
        meta: { ...meta, deliveryId: String(escrow.delivery) },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      logger.error(
        `[EscrowLedgerService] Failed to write audit log for escrow ${String(
          escrow._id,
        )}: ${message}`,
      );
    }
  }
}

export const escrowLedgerService = new EscrowLedgerService();
export default escrowLedgerService;
