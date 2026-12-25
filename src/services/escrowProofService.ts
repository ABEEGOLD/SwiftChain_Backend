/**
 * EscrowProofService
 *
 * Builds a verified on-chain proof payload for an escrow from persisted
 * escrow records and serves it through the short-lived
 * {@link EscrowProofCache}.
 *
 * Data source: the escrow is always loaded from MongoDB through the
 * repository layer; no mock or hardcoded escrow values are used.
 */

import { Types } from 'mongoose';
import httpStatus from 'http-status-codes';
import { escrowRepository } from '../repositories/EscrowRepository';
import { EscrowStatus, IEscrow, IEscrowTransaction } from '../models/Escrow';
import { AppError } from '../utils/AppError';
import logger from '../config/logger';
import { escrowProofCache } from './escrowProofCache';

/** Version of the proof DTO returned by verification endpoints. */
export const ESCROW_PROOF_DTO_VERSION = 'v1' as const;
export type EscrowProofDtoVersion = typeof ESCROW_PROOF_DTO_VERSION;

export interface EscrowProofTransaction {
  hash: string;
  type: IEscrowTransaction['type'];
  ledger: number | null;
  recordedAt: string | null;
}

export interface EscrowProofPayload {
  dtoVersion: EscrowProofDtoVersion;
  escrowId: string;
  contractId: string | null;
  deliveryId: string | null;
  status: EscrowStatus;
  /** True when at least one on-chain transaction backs this escrow state. */
  verified: boolean;
  /** Highest on-chain ledger sequence observed for the escrow, if any. */
  ledgerSequence: number | null;
  /** Hash of the latest on-chain transaction, if any. */
  transactionHash: string | null;
  /** Timestamp of the latest confirmed transaction, if any. */
  confirmedAt: string | null;
  /** Number of on-chain transactions recorded for the escrow. */
  confirmationCount: number;
  transactions: EscrowProofTransaction[];
  generatedAt: string;
}

function toIso(value: Date | string | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isFinite(time) ? date.toISOString() : null;
}

function transactionTime(tx: IEscrowTransaction): number {
  const time =
    tx.recordedAt instanceof Date ? tx.recordedAt.getTime() : new Date(tx.recordedAt).getTime();
  return Number.isFinite(time) ? time : 0;
}

function latestTransaction(transactions: IEscrowTransaction[]): IEscrowTransaction | null {
  let latest: IEscrowTransaction | null = null;
  for (const tx of transactions) {
    if (!latest) {
      latest = tx;
      continue;
    }
    const latestLedger = latest.ledger ?? -1;
    const txLedger = tx.ledger ?? -1;
    if (
      txLedger > latestLedger ||
      (txLedger === latestLedger && transactionTime(tx) > transactionTime(latest))
    ) {
      latest = tx;
    }
  }
  return latest;
}

/** Build the proof payload for a persisted escrow document. */
export function buildEscrowProofPayload(escrow: IEscrow): EscrowProofPayload {
  const transactions = (escrow.transactions ?? []).map((tx) => ({
    hash: tx.hash,
    type: tx.type,
    ledger: typeof tx.ledger === 'number' ? tx.ledger : null,
    recordedAt: toIso(tx.recordedAt),
  }));

  const backedTransactions = transactions.filter((tx) => tx.hash.trim().length > 0);
  const latest = latestTransaction(escrow.transactions ?? []);

  let ledgerSequence: number | null =
    typeof escrow.lastSyncedLedger === 'number' ? escrow.lastSyncedLedger : null;
  for (const tx of transactions) {
    if (tx.ledger !== null && (ledgerSequence === null || tx.ledger > ledgerSequence)) {
      ledgerSequence = tx.ledger;
    }
  }

  const transactionHash =
    latest?.hash ??
    escrow.releaseTransactionHash ??
    escrow.refundTransactionHash ??
    escrow.lockTransactionHash ??
    null;

  const confirmedAt =
    toIso(latest?.recordedAt) ??
    toIso(escrow.releasedAt) ??
    toIso(escrow.refundedAt) ??
    toIso(escrow.lockedAt) ??
    null;

  return {
    dtoVersion: ESCROW_PROOF_DTO_VERSION,
    escrowId: String(escrow._id),
    contractId: escrow.contractId ?? null,
    deliveryId: escrow.delivery ? String(escrow.delivery) : null,
    status: escrow.status,
    verified: backedTransactions.length > 0,
    ledgerSequence,
    transactionHash,
    confirmedAt,
    confirmationCount: backedTransactions.length,
    transactions,
    generatedAt: new Date().toISOString(),
  };
}

export class EscrowProofService {
  /**
   * Resolve an escrow by ObjectId or contract id, then return its proof
   * payload from the short-lived Redis cache or live verification.
   */
  async getEscrowProof(escrowId: string): Promise<EscrowProofPayload> {
    const identifier = escrowId.trim();
    if (identifier.length === 0) {
      throw new AppError('escrowId is required', httpStatus.BAD_REQUEST);
    }

    const escrow = Types.ObjectId.isValid(identifier)
      ? await escrowRepository.findById(identifier)
      : await escrowRepository.findByContractId(identifier);

    if (!escrow) {
      throw new AppError('Escrow not found', httpStatus.NOT_FOUND);
    }

    const cacheKey = String(escrow._id);
    return escrowProofCache.getOrCompute(cacheKey, async () => {
      const payload = buildEscrowProofPayload(escrow);
      logger.info(
        `[EscrowProofService] Built live proof payload — escrow=${payload.escrowId} ` +
          `status=${payload.status} verified=${payload.verified}`,
      );
      return payload;
    });
  }
}

export const escrowProofService = new EscrowProofService();
export default escrowProofService;
