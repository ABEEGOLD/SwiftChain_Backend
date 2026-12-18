import { IEscrow } from '../models/Escrow';
import { DeliveryMilestone } from '../models/DeliveryEvent';
import { IDelivery } from '../models/Delivery';
import { deliveryRepository, DeliveryRepository } from '../repositories/DeliveryRepository';
import { deliveryService, DeliveryService } from './delivery.service';
import { notificationService, NotificationService } from './notificationService';
import { webhookService, WebhookService } from './webhookService';
import { escrowVerificationService, EscrowVerificationService } from './escrowVerificationService';
import { emitEscrowLifecycle } from '../sockets/connectionHandler';
import type {
  EscrowVerificationProof,
  EscrowVerificationResponse,
} from '../interfaces/escrowVerification';
import logger from '../config/logger';

export type EscrowLifecycleStatus = 'locked' | 'released';

export class EscrowLifecycleService {
  constructor(
    private readonly deliveries: DeliveryRepository = deliveryRepository,
    private readonly deliveryMilestones: DeliveryService = deliveryService,
    private readonly notifications: NotificationService = notificationService,
    private readonly webhooks: WebhookService = webhookService,
    private readonly verification: EscrowVerificationService = escrowVerificationService,
  ) {}

  /** Fan out a confirmed indexer event without allowing consumer failures to roll it back. */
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
        `[EscrowLifecycleService] Delivery lookup failed for escrow=${String(escrow._id)}: ${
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

    let verification: EscrowVerificationResponse | undefined;
    try {
      verification = await this.verification.createSnapshot({ escrow, latestLedger });
    } catch (error) {
      logger.error(
        `[EscrowLifecycleService] Verification snapshot unavailable for escrow=${String(
          escrow._id,
        )}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let stale = verification?.stale ?? true;
    if (!verification) {
      try {
        stale = await this.verification.isLedgerStale(escrow, latestLedger);
      } catch (error) {
        logger.error(
          `[EscrowLifecycleService] Ledger freshness check failed for escrow=${String(
            escrow._id,
          )}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const proof = verification?.proof ?? this.buildProof(escrow, status, latestLedger);
    if (!proof.transactionHash) {
      logger.error(
        `[EscrowLifecycleService] Confirmed escrow event has no persisted transaction hash — escrow=${String(
          escrow._id,
        )}`,
      );
      return;
    }

    if (verification) {
      await this.runConsumer('timeline', String(escrow._id), () =>
        this.deliveryMilestones.appendEscrowVerification(
          delivery,
          status === 'locked'
            ? DeliveryMilestone.ESCROW_VERIFIED
            : DeliveryMilestone.ESCROW_RELEASED,
          verification,
        ),
      );
    }

    const recipients = this.getParticipantIds(delivery);
    const escrowId = String(escrow._id);
    await Promise.all([
      this.runConsumer('push', escrowId, () =>
        this.notifications.notifyEscrowLifecycle(delivery, escrowId, status, proof, stale),
      ),
      this.runConsumer('webhook', escrowId, () =>
        this.webhooks.dispatchEscrowEvent(delivery, escrowId, status, proof, stale, verification),
      ),
      this.runConsumer('socket', escrowId, async () =>
        emitEscrowLifecycle(String(delivery._id), recipients, {
          deliveryId: String(delivery._id),
          escrowId,
          status,
          proof,
          stale,
        }),
      ),
    ]);
  }

  private buildProof(
    escrow: IEscrow,
    status: EscrowLifecycleStatus,
    latestLedger: number,
  ): EscrowVerificationProof {
    const transactionType = status === 'locked' ? 'fund' : 'release';
    const transaction = escrow.transactions
      .filter((entry) => entry.type === transactionType)
      .sort((left, right) => (right.ledger ?? 0) - (left.ledger ?? 0))[0];
    const ledger = transaction?.ledger ?? escrow.lastSyncedLedger ?? null;
    const transactionHash =
      transaction?.hash ??
      (status === 'locked' ? escrow.lockTransactionHash : escrow.releaseTransactionHash) ??
      null;

    return {
      ledger,
      transactionHash,
      confirmationCount: ledger === null || latestLedger < ledger ? 0 : latestLedger - ledger + 1,
    };
  }

  private getParticipantIds(delivery: IDelivery): string[] {
    return [
      delivery.sender ? String(delivery.sender) : '',
      delivery.userId ?? '',
      delivery.driverId ?? '',
    ].filter((userId): userId is string => userId.length > 0);
  }

  private async runConsumer(
    consumer: 'timeline' | 'push' | 'webhook' | 'socket',
    escrowId: string,
    run: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      logger.error(
        `[EscrowLifecycleService] ${consumer} consumer failed for escrow=${escrowId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

export const escrowLifecycleService = new EscrowLifecycleService();
