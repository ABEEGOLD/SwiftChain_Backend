import type { IEscrow } from '../models/Escrow';
import { DeliveryMilestone } from '../models/DeliveryEvent';
import type { IDelivery } from '../models/Delivery';
import { deliveryRepository, DeliveryRepository } from '../repositories/DeliveryRepository';
import { deliveryService, DeliveryService } from './delivery.service';
import {
  escrowVerificationService,
  EscrowStatusVerificationService,
} from './escrowStatusVerificationService';
import type { EscrowVerificationResponse } from '../interfaces/escrowVerification';
import logger from '../config/logger';

export type EscrowLifecycleStatus = 'locked' | 'released';

export class EscrowLifecycleService {
  constructor(
    private readonly deliveries: DeliveryRepository = deliveryRepository,
    private readonly deliveryMilestones: DeliveryService = deliveryService,
    private readonly verification: EscrowStatusVerificationService = escrowVerificationService,
  ) {}

  async dispatchConfirmed(
    escrow: IEscrow,
    status: EscrowLifecycleStatus,
    latestLedger: number,
  ): Promise<void> {
    let delivery: IDelivery | null;
    try {
      delivery = await this.deliveries.findById(String(escrow.delivery));
    } catch (error) {
      logger.error(
        `[EscrowLifecycleService] Delivery lookup failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    if (!delivery) {
      logger.error(
        `[EscrowLifecycleService] Delivery missing for confirmed escrow=${String(escrow._id)}`,
      );
      return;
    }

    let verification: EscrowVerificationResponse;
    try {
      verification = await this.verification.createSnapshot({ escrow, latestLedger });
    } catch (error) {
      logger.error(
        `[EscrowLifecycleService] Verification snapshot unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }

    try {
      await this.deliveryMilestones.appendEscrowVerification(
        delivery,
        status === 'locked' ? DeliveryMilestone.ESCROW_VERIFIED : DeliveryMilestone.ESCROW_RELEASED,
        verification,
      );
    } catch (error) {
      logger.error(
        `[EscrowLifecycleService] Timeline attachment failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

export const escrowLifecycleService = new EscrowLifecycleService();
