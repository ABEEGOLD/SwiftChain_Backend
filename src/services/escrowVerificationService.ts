import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import { EscrowStatus } from '../models/Escrow';
import type { IEscrow } from '../models/Escrow';
import {
  EscrowVerificationResponse,
  serializeEscrowVerificationResponse,
  ESCROW_VERIFICATION_RESPONSE_VERSION,
} from '../interfaces/escrowVerification';
import { escrowRepository, EscrowRepository } from '../repositories/EscrowRepository';
import { deliveryRepository, DeliveryRepository } from '../repositories/DeliveryRepository';
import type { IDelivery } from '../models/Delivery';
import {
  indexerStatusRepository,
  IndexerStatusRepository,
} from '../repositories/IndexerStatusRepository';
import type { ISorobanRpcClient } from './providers/sorobanRpcClient';
import { defaultSorobanRpcClient } from './providers/adapters';
import { stellarConfig } from '../config/stellar';
import { EscrowBalanceVerifier, escrowBalanceVerifier } from './escrowBalanceVerifier';
import env from '../config/env';
import AppError from '../utils/AppError';
import prometheusMetricsService from './prometheusMetricsService';
import { verificationFailureError } from './verificationFailure';
import { webhookService } from './webhookService';
import { WebhookEvent } from '../models/WebhookSubscription';

export interface EscrowVerificationRequester {
  id: string;
  role: string;
}

interface VerificationSnapshotInput {
  escrow: IEscrow;
  latestLedger: number;
}

type ProofTransactionType = 'fund' | 'release' | 'refund';

export class EscrowVerificationService {
  constructor(
    private readonly escrows: EscrowRepository = escrowRepository,
    private readonly deliveries: DeliveryRepository = deliveryRepository,
    private readonly indexerStatuses: IndexerStatusRepository = indexerStatusRepository,
    private readonly rpcClient: Pick<
      ISorobanRpcClient,
      'getLatestLedger'
    > = defaultSorobanRpcClient,
    private readonly signingSecret: string = env.ESCROW_VERIFICATION_SIGNING_SECRET,
    private readonly now: () => Date = (): Date => new Date(),
    private readonly webhooks: WebhookService = webhookService,
    private readonly balanceVerifier: EscrowBalanceVerifier = escrowBalanceVerifier,
  ) {}

  async getByEscrowId(
    identifier: string,
    requester: EscrowVerificationRequester,
  ): Promise<EscrowVerificationResponse> {
    const escrow = await this.escrows.findByIdOrContractId(identifier.trim());
    if (!escrow) throw new AppError('Escrow not found', StatusCodes.NOT_FOUND);
    return this.getForEscrow(escrow, requester);
  }

  async getByDeliveryId(
    deliveryId: string,
    requester: EscrowVerificationRequester,
  ): Promise<EscrowVerificationResponse> {
    if (!/^[a-f\d]{24}$/i.test(deliveryId)) {
      throw new AppError('Invalid deliveryId', StatusCodes.BAD_REQUEST);
    }
    const escrow = await this.escrows.findByDeliveryId(deliveryId);
    if (!escrow) {
      throw new AppError('Escrow not found for delivery', StatusCodes.NOT_FOUND);
    }
    return this.getForEscrow(escrow, requester);
  }

  async getByContractId(
    contractId: string,
    requester: EscrowVerificationRequester,
  ): Promise<EscrowVerificationResponse> {
    const escrow = await this.escrows.findByContractId(contractId);
    if (!escrow) {
      throw new AppError('Escrow not found for contract', StatusCodes.NOT_FOUND);
    }
    return this.getForEscrow(escrow, requester);
  }

  async listBySchemaVersion(schemaVersion?: string): Promise<IEscrow[]> {
    return schemaVersion
      ? this.escrows.findBySchemaVersion(schemaVersion, { sort: { updatedAt: -1 }, limit: 100 })
      : this.escrows.findNeedingReverification({ sort: { updatedAt: -1 }, limit: 100 });
  }

  /** Build a signed timeline snapshot from a ledger already read by the indexer. */
  async createSnapshot(input: VerificationSnapshotInput): Promise<EscrowVerificationResponse> {
    if (!Number.isSafeInteger(input.latestLedger) || input.latestLedger < 0) {
      throw new AppError(
        'Soroban RPC returned an invalid latest-ledger sequence.',
        StatusCodes.BAD_GATEWAY,
        true,
        'ESCROW_RPC_INVALID_RESPONSE',
      );
    }
    return this.serializeAtLedger(input.escrow, input.latestLedger);
  }

  async isLedgerStale(escrow: IEscrow, latestLedger: number): Promise<boolean> {
    const checkpoint = await this.indexerStatuses.findByNetwork(stellarConfig.network);
    const proofLedger = this.selectProofTransaction(escrow)?.ledger ?? escrow.lastSyncedLedger ?? 0;
    const latestKnownLedger = Math.max(
      checkpoint?.lastProcessedLedger ?? 0,
      escrow.lastSyncedLedger ?? 0,
      proofLedger,
    );
    return latestLedger < latestKnownLedger;
  }

  private async getForEscrow(
    escrow: IEscrow,
    requester: EscrowVerificationRequester,
  ): Promise<EscrowVerificationResponse> {
    const startedAt = Date.now();
    const network = env.STELLAR_NETWORK;
    const delivery = await this.assertAccess(escrow, requester);

    let latestLedger: number;
    try {
      latestLedger = (await this.rpcClient.getLatestLedger()).sequence;
    } catch (error) {
      prometheusMetricsService.recordEscrowVerification(network, 'failed', Date.now() - startedAt);
      const classified = verificationFailureError(error, 'Escrow verification is unavailable because the Soroban RPC endpoint could not be reached.');
      throw classified;
    }

    if (!Number.isSafeInteger(latestLedger) || latestLedger < 0) {
      throw new AppError(
        'Soroban RPC returned an invalid latest-ledger sequence.',
        StatusCodes.BAD_GATEWAY,
        true,
        'ESCROW_RPC_INVALID_RESPONSE',
      );
    }

    if (Date.now() - startedAt > env.ESCROW_VERIFICATION_SLA_MS) {
      prometheusMetricsService.recordEscrowVerification(network, 'failed', Date.now() - startedAt);
      throw new AppError(
        `Escrow verification exceeded the ${env.ESCROW_VERIFICATION_SLA_MS}ms SLA.`,
        StatusCodes.SERVICE_UNAVAILABLE,
        true,
        'ESCROW_VERIFY_TIMEOUT',
      );
    }
    const result = await this.serializeAtLedger(escrow, latestLedger);
    prometheusMetricsService.recordEscrowVerification(network, result.stale ? 'drift' : 'verified', Date.now() - startedAt);
    void webhookService.dispatchEscrowVerificationEvent(
      delivery,
      result.stale ? WebhookEvent.ESCROW_DRIFT_DETECTED : WebhookEvent.ESCROW_VERIFIED,
      {
        escrowId: String(escrow._id),
        network,
        outcome: result.stale ? 'drift' : 'verified',
        proofReference: result.proof.transactionHash ?? undefined,
        driftDelta: result.stale ? 1 : undefined,
      },
    );
    prometheusMetricsService.recordEscrowVerificationEvent(result.stale ? 'escrow.drift_detected' : 'escrow.verified');
    return result;
  }

  private async assertAccess(
    escrow: IEscrow,
    requester: EscrowVerificationRequester,
  ): Promise<IDelivery> {
    const delivery = await this.deliveries.findById(String(escrow.delivery));
    if (!delivery) throw new AppError('Delivery not found for escrow', StatusCodes.NOT_FOUND);

    if (requester.role === 'admin') return delivery;

    const participants = [delivery.sender, delivery.userId, delivery.driverId]
      .filter((id): id is NonNullable<typeof id> => Boolean(id))
      .map(String);

    if (!participants.includes(requester.id)) {
      throw new AppError(
        'You are not allowed to view this escrow verification.',
        StatusCodes.FORBIDDEN,
      );
    }
    return delivery;
  }

  private async serializeAtLedger(
    escrow: IEscrow,
    latestLedger: number,
    activeAbiVersion = env.CONTRACT_ABI_EXPECTED_VERSION,
    archived = false,
  ): Promise<EscrowVerificationResponse> {
    const selectedTransaction = this.selectProofTransaction(escrow);
    const proofLedger = selectedTransaction?.ledger ?? escrow.lastSyncedLedger ?? null;
    const stale = archived;
    const verifiedAt = this.now().toISOString();
    const assetCode = escrow.assetCode ?? escrow.asset;

    if (!assetCode) {
      throw new AppError(
        'Escrow verification data is missing its persisted asset code.',
        StatusCodes.INTERNAL_SERVER_ERROR,
        true,
        'ESCROW_DATA_INCOMPLETE',
      );
    }

    const balanceCheck = await this.balanceVerifier.check(escrow, assetCode);

    const unsigned = {
      version: ESCROW_VERIFICATION_RESPONSE_VERSION,
      network: env.STELLAR_NETWORK,
      status: escrow.status,
      stale,
      availability: archived ? ('escrow_archived' as const) : ('live' as const),
      archival: archived
        ? {
            archivedAt: escrow.archivedAt?.toISOString() ?? verifiedAt,
            restoreRequired: true,
            explanation:
              'Soroban contract state is archived. This response contains the last known off-chain snapshot and requires archival restoration before live verification.',
          }
        : null,
      verificationSchema: {
        schemaVersion: ESCROW_VERIFICATION_RESPONSE_VERSION,
        abiVersion: activeAbiVersion,
        needsReverify: Boolean(escrow.abiVersion && escrow.abiVersion !== activeAbiVersion),
      },
      proof: {
        ledger: proofLedger,
        transactionHash: selectedTransaction?.hash ?? this.fallbackTransactionHash(escrow),
        confirmationCount:
          proofLedger === null || latestLedger < proofLedger ? 0 : latestLedger - proofLedger + 1,
      },
      timestamps: {
        createdAt: escrow.createdAt.toISOString(),
        updatedAt: escrow.updatedAt.toISOString(),
        lockedAt: escrow.lockedAt?.toISOString() ?? null,
        releasedAt: escrow.releasedAt?.toISOString() ?? null,
        refundedAt: escrow.refundedAt?.toISOString() ?? null,
        verifiedAt,
      },
      balances: {
        amount: escrow.amount,
        assetCode,
        assetIssuer: escrow.assetIssuer ?? null,
        // Inside the signed envelope deliberately: an attestation that the
        // backend's own figure is self-consistent is worth little, so the
        // contract comparison is signed along with it (#349).
        ...balanceCheck,
      },
    };

    let attestation: EscrowVerificationResponse['attestation'] = null;
    if (!stale) {
      if (this.signingSecret.length < 32) {
        throw new AppError(
          'Escrow verification signing secret must contain at least 32 characters.',
          StatusCodes.SERVICE_UNAVAILABLE,
          true,
          'ESCROW_ATTESTATION_NOT_CONFIGURED',
        );
      }

      attestation = {
        algorithm: 'HMAC-SHA256',
        signature: crypto
          .createHmac('sha256', this.signingSecret)
          .update(JSON.stringify(unsigned))
          .digest('hex'),
        signedAt: verifiedAt,
      };
    }

    return serializeEscrowVerificationResponse({ ...unsigned, attestation });
  }

  private selectProofTransaction(escrow: IEscrow): IEscrow['transactions'][number] | undefined {
    const type: ProofTransactionType =
      escrow.status === EscrowStatus.RELEASED
        ? 'release'
        : escrow.status === EscrowStatus.REFUNDED
          ? 'refund'
          : 'fund';

    return escrow.transactions
      .filter((transaction) => transaction.type === type)
      .sort((left, right) => (right.ledger ?? 0) - (left.ledger ?? 0))[0];
  }

  private fallbackTransactionHash(escrow: IEscrow): string | null {
    if (escrow.status === EscrowStatus.RELEASED) return escrow.releaseTransactionHash ?? null;
    if (escrow.status === EscrowStatus.REFUNDED) return escrow.refundTransactionHash ?? null;
    return escrow.lockTransactionHash ?? null;
  }

  private resolveActiveAbiVersion(escrow: IEscrow): string {
    const snapshot = contractAbiService.getSnapshot();
    const status = snapshot.contracts.find(
      (contract) => contract.contractId === escrow.contractId || contract.name === 'escrow',
    );
    return status?.currentVersion ?? status?.expectedVersion ?? env.CONTRACT_ABI_EXPECTED_VERSION;
  }
}

export const escrowVerificationService = new EscrowVerificationService();
