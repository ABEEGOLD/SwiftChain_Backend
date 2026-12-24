import EventLog, { type IEventLog } from '../models/EventLog';

/**
 * Read-only persistence gateway for data used to verify escrow proofs.
 *
 * The escrow record and its transaction hashes come from
 * {@link EscrowRepository}; this repository resolves the corresponding
 * ingested on-chain events so the proof carries event hashes and ledger
 * coordinates from the indexer.
 */
export class EscrowProofRepository {
  async findEventLogsByTransactionHashes(hashes: readonly string[]): Promise<IEventLog[]> {
    const uniqueHashes = Array.from(
      new Set(hashes.map((hash) => hash.trim()).filter((hash) => hash.length > 0)),
    );
    if (uniqueHashes.length === 0) return [];

    return EventLog.find({ transactionHash: { $in: uniqueHashes } })
      .sort({ ledgerSequence: 1, createdAt: 1 })
      .lean<IEventLog[]>()
      .exec();
  }
}

export const escrowProofRepository = new EscrowProofRepository();
export default escrowProofRepository;
