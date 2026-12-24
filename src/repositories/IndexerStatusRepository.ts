import { IndexerStatus, IIndexerStatus } from '../models/IndexerStatus';
import { BaseRepository } from './BaseRepository';

/** Persistence gateway for the indexer's per-network ledger checkpoints. */
export class IndexerStatusRepository extends BaseRepository<IIndexerStatus> {
  constructor() {
    super(IndexerStatus);
  }

  async findByNetwork(network: string): Promise<IIndexerStatus | null> {
    return this.findOne({ network });
  }
}

export const indexerStatusRepository = new IndexerStatusRepository();
