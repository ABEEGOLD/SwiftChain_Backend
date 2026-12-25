import { Types } from 'mongoose';
import EscrowProof, { IEscrowProof } from '../models/EscrowProof';
import { BaseRepository } from './BaseRepository';

export class EscrowProofRepository extends BaseRepository<IEscrowProof> {
  constructor() {
    super(EscrowProof);
  }

  async findLatestForEscrow(escrowId: string, network: string): Promise<IEscrowProof | null> {
    if (!this.isValidId(escrowId)) return null;
    return this.findOne(
      { escrow: new Types.ObjectId(escrowId), network },
      { sort: { createdAt: -1 } },
    );
  }

  async purgeExpired(now: Date, limit: number): Promise<IEscrowProof[]> {
    const candidates = await this.model
      .find({
        state: { $ne: 'purged' },
        retainedUntil: { $lte: now },
        disputeProtected: false,
        auditProtected: false,
      })
      .sort({ retainedUntil: 1, _id: 1 })
      .limit(limit)
      .exec();

    if (candidates.length === 0) return [];
    const ids = candidates.map((proof) => proof._id);
    await this.model.updateMany(
      { _id: { $in: ids }, state: { $ne: 'purged' } },
      {
        $set: { state: 'purged', purgedAt: now },
        $unset: { payload: 1, publicTokenDigest: 1 },
      },
    );
    return candidates;
  }
}

export const escrowProofRepository = new EscrowProofRepository();
