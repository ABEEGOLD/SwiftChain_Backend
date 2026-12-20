import BundleAttestation, { IBundleAttestation } from '../models/BundleAttestation';
import { BaseRepository } from './BaseRepository';

/**
 * Persistence gateway for the `BundleAttestation` collection.
 */
export class BundleAttestationRepository extends BaseRepository<IBundleAttestation> {
  constructor() {
    super(BundleAttestation);
  }

  /** Find an attestation bundle by its external `bundleId`. */
  async findByBundleId(bundleId: string): Promise<IBundleAttestation | null> {
    return this.findOne({ bundleId });
  }

  /** Find the most recent bundle attestation covering a given delivery id. */
  async findLatestByDeliveryId(deliveryId: string): Promise<IBundleAttestation | null> {
    return BundleAttestation.findOne({ deliveryIds: deliveryId })
      .sort({ attestedAt: -1 })
      .exec();
  }

  /** List all bundle attestations associated with a pool id, newest first. */
  async findByPoolId(poolId: string): Promise<IBundleAttestation[]> {
    return this.find({ poolId }, { sort: { attestedAt: -1 } });
  }
}

export const bundleAttestationRepository = new BundleAttestationRepository();
export default bundleAttestationRepository;
