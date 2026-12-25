/**
 * Service layer for escrow lifecycle events confirmed by the Soroban indexer.
 * Database transitions are atomic and idempotent; notification consumers are
 * isolated so downstream outages cannot roll back indexed state.
 */

import { EscrowStatus } from '../models/Escrow';
import type { IEscrow, IEscrowTransaction } from '../models/Escrow';
import { escrowService } from './escrow.service';
import type { EscrowFundedInput, EscrowService } from './escrow.service';
import { EscrowResolvedEvent } from '../indexer/types/escrowEvents';
import { escrowRepository, EscrowRepository } from '../repositories/EscrowRepository';
import { escrowLifecycleService, EscrowLifecycleService } from './escrowLifecycleService';
import logger from '../config/logger';
import { escrowProofCache } from './escrowProofCache';

const TERMINAL_ESCROW_STATUSES = [EscrowStatus.RELEASED, EscrowStatus.REFUNDED];

export class EscrowIndexerService {
  constructor(
    private readonly escrows: EscrowRepository = escrowRepository,
    private readonly escrowRecorder: EscrowService = escrowService,
    private readonly lifecycle: EscrowLifecycleService = escrowLifecycleService,
  ) {}

  /** Persist an indexed lock and fan out its proof when the transaction is new. */
  async handleEscrowFunded(input: EscrowFundedInput, latestLedger: number): Promise<IEscrow> {
    const replay = await this.escrows.findByTransactionHash(
      input.contractId,
      input.transactionHash,
    );
    if (replay) {
      logger.info(
        `[EscrowIndexerService] Skipping already-processed escrow_funded txHash=${input.transactionHash}`,
      );
      return replay;
    }

    const escrow = await this.escrowRecorder.recordEscrowFunded(input);
    await this.lifecycle.dispatchConfirmed(escrow, 'locked', latestLedger);
    return escrow;
  }

    await escrowProofCache.invalidateIfNewer(String(updated._id), {
      ledgerSequence: ledger,
      transactionHash,
      confirmedAt: new Date(timestamp * 1000),
    });

    await escrowProofCache.invalidateIfNewer(String(updated._id), {
      ledgerSequence: ledger,
      transactionHash,
      confirmedAt: new Date(timestamp * 1000),
    });

    logger.info(
      `[EscrowIndexerService] Escrow released: escrowId=${escrowId} txHash=${transactionHash} ledger=${ledger}`,
    );
  async handleEscrowReleased(
    event: EscrowResolvedEvent,
    latestLedger: number = event.ledger,
  ): Promise<void> {
    const updated = await this.recordResolution(event, EscrowStatus.RELEASED);
    if (updated) await this.lifecycle.dispatchConfirmed(updated, 'released', latestLedger);
  }

  async handleEscrowRefunded(
    event: EscrowResolvedEvent,
    _latestLedger: number = event.ledger,
  ): Promise<void> {
    await this.recordResolution(event, EscrowStatus.REFUNDED);
  }

  async getEscrowByEscrowId(escrowId: string): Promise<IEscrow | null> {
    return this.escrows.findByIdOrContractId(escrowId, { lean: true });
  }

  private async recordResolution(
    event: EscrowResolvedEvent,
    status: EscrowStatus.RELEASED | EscrowStatus.REFUNDED,
  ): Promise<IEscrow | null> {
    const { escrowId, transactionHash, ledger, timestamp } = event;
    const replay = await this.escrows.findByTransactionHash(escrowId, transactionHash);
    if (replay) {
      logger.info(
        `[EscrowIndexerService] Skipping already-processed ${event.type} txHash=${transactionHash}`,
      );
      return null;
    }

    const transaction: IEscrowTransaction = {
      hash: transactionHash,
      type: status === EscrowStatus.RELEASED ? 'release' : 'refund',
      ledger,
      recordedAt: new Date(),
    };
    const updated = await this.escrows.recordIndexedResolution(
      escrowId,
      status,
      transaction,
      new Date(timestamp * 1000),
      TERMINAL_ESCROW_STATUSES,
    );

    if (!updated) {
      logger.warn(
        `[EscrowIndexerService] ${event.type}: no update for escrowId=${escrowId} — already resolved or not found`,
      );
      return null;
    }

    await escrowProofCache.invalidateIfNewer(String(updated._id), {
      ledgerSequence: ledger,
      transactionHash,
      confirmedAt: new Date(timestamp * 1000),
    });

    logger.info(
      `[EscrowIndexerService] ${event.type}: escrowId=${escrowId} txHash=${transactionHash} ledger=${ledger}`,
    );
    return updated;
  }
}

export const escrowIndexerService = new EscrowIndexerService();
