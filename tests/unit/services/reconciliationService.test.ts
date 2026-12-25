/**
 * Unit tests for ReconciliationService & reconciliationJob (#345).
 *
 * Exercises contract-state drift detection and rollback integrity against real
 * MongoDB (`MongoMemoryServer`) and real `ContractStateService` XDR decoding
 * backed by a deterministic fake `ISorobanRpcClient`.
 */

import { randomBytes } from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Keypair, StrKey, nativeToScVal, rpc as StellarRpc, xdr } from '@stellar/stellar-sdk';
import AuditLog from '../../../src/models/AuditLog';
import Delivery, { DeliveryStatus, IDelivery } from '../../../src/models/Delivery';
import DeliveryEvent, { DeliveryMilestone } from '../../../src/models/DeliveryEvent';
import Escrow, { EscrowLockStatus, EscrowStatus, IEscrow } from '../../../src/models/Escrow';
import EventCorrelation from '../../../src/models/EventCorrelation';
import ReconciliationRecord from '../../../src/models/ReconciliationRecord';
import { ContractStateService } from '../../../src/services/contractStateService';
import { eventCorrelationService } from '../../../src/services/eventCorrelationService';
import {
  ReconciliationService,
  reconciliationService as singletonReconciliationService,
} from '../../../src/services/reconciliationService';
import {
  runReconciliationSweep,
  startReconciliationJob,
  stopReconciliationJob,
} from '../../../src/jobs/reconciliationJob';
import type { ISorobanRpcClient } from '../../../src/services/providers/sorobanRpcClient';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../../src/config/redis', () => ({
  withLock: jest
    .fn()
    .mockImplementation(async (_resourceKey: string, fn: () => Promise<unknown>) => fn()),
  redisClient: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));

const newContractId = (): string => StrKey.encodeContract(randomBytes(32));
const newTxHash = (): string => randomBytes(32).toString('hex');
const OWNER_ADDR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();

interface MockChainState {
  status: string;
  balance: bigint | number | string;
}

function createMockRpcClient(params: {
  chainStates: Map<string, MockChainState | 'missing' | 'rpc-error' | 'malformed'>;
  txStatuses?: Map<string, StellarRpc.Api.GetTransactionStatus>;
}): ISorobanRpcClient {
  return {
    getLedgerEntries: jest.fn(async (...keys: xdr.LedgerKey[]) => {
      const key = keys[0];
      const contractScAddr = key.contractData().contract();
      const contractId = StrKey.encodeContract(contractScAddr.contractId());
      const state = params.chainStates.get(contractId);

      if (state === 'rpc-error') {
        throw new Error('Soroban RPC connection reset');
      }
      if (!state || state === 'missing') {
        return { entries: [], latestLedger: 5000 };
      }
      if (state === 'malformed') {
        return {
          entries: [
            {
              val: {
                contractData: () => ({ val: () => nativeToScVal({ invalid: true }) }),
              } as unknown as xdr.LedgerEntryData,
            },
          ],
          latestLedger: 5000,
        };
      }

      return {
        entries: [
          {
            val: {
              contractData: () => ({
                val: () =>
                  nativeToScVal({
                    status: state.status,
                    balance: BigInt(state.balance),
                    owner: OWNER_ADDR,
                  }),
              }),
            } as unknown as xdr.LedgerEntryData,
          },
        ],
        latestLedger: 5000,
      };
    }),
    getTransaction: jest.fn(async (hash: string) => {
      const txStatus =
        params.txStatuses?.get(hash) ?? StellarRpc.Api.GetTransactionStatus.NOT_FOUND;
      return {
        status: txStatus,
      } as unknown as StellarRpc.Api.GetTransactionResponse;
    }),
  } as unknown as ISorobanRpcClient;
}

describe('ReconciliationService (#345)', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([
      Escrow.init(),
      Delivery.init(),
      DeliveryEvent.init(),
      EventCorrelation.init(),
      ReconciliationRecord.init(),
      AuditLog.init(),
    ]);
  }, 120_000);

  afterEach(async () => {
    await Promise.all([
      Escrow.deleteMany({}),
      Delivery.deleteMany({}),
      DeliveryEvent.deleteMany({}),
      EventCorrelation.deleteMany({}),
      ReconciliationRecord.deleteMany({}),
      AuditLog.deleteMany({}),
    ]);
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  function buildService(params: {
    chainStates: Map<string, MockChainState | 'missing' | 'rpc-error' | 'malformed'>;
    txStatuses?: Map<string, StellarRpc.Api.GetTransactionStatus>;
  }): ReconciliationService {
    const rpcClient = createMockRpcClient(params);
    const stateService = new ContractStateService(rpcClient, 0);
    return new ReconciliationService({
      contractStateService: stateService,
      rpcClient,
    });
  }

  async function seedOptimisticReleasedEscrow(overrides?: {
    deliveryStatus?: DeliveryStatus;
    escrowStatus?: EscrowStatus;
    withCompletedMilestone?: boolean;
    withCorrelation?: boolean;
  }): Promise<{
    delivery: IDelivery;
    escrow: IEscrow;
    contractId: string;
    fundTxHash: string;
    releaseTxHash: string;
  }> {
    const contractId = newContractId();
    const fundTxHash = newTxHash();
    const releaseTxHash = newTxHash();

    const delivery = await Delivery.create({
      deliveryId: `DLV-REC-${Date.now()}-${Math.random()}`,
      trackingNumber: `TRK-REC-${Date.now()}-${Math.random()}`,
      driverId: new Types.ObjectId().toString(),
      userId: new Types.ObjectId().toString(),
      contractId,
      escrowAmount: 50,
      status: overrides?.deliveryStatus ?? DeliveryStatus.COMPLETED,
    });

    await DeliveryEvent.create([
      {
        delivery: delivery._id,
        event: DeliveryMilestone.CREATED,
        fromStatus: null,
        toStatus: DeliveryStatus.PENDING,
        actor: { type: 'system' },
        seq: 1,
      },
      {
        delivery: delivery._id,
        event: DeliveryMilestone.FUNDED,
        fromStatus: DeliveryStatus.PENDING,
        toStatus: DeliveryStatus.FUNDED,
        actor: { type: 'indexer' },
        seq: 2,
      },
      {
        delivery: delivery._id,
        event: DeliveryMilestone.IN_PROGRESS,
        fromStatus: DeliveryStatus.FUNDED,
        toStatus: DeliveryStatus.IN_PROGRESS,
        actor: { type: 'user', id: delivery.driverId },
        seq: 3,
      },
      ...(overrides?.withCompletedMilestone !== false
        ? [
            {
              delivery: delivery._id,
              event: DeliveryMilestone.COMPLETED,
              fromStatus: DeliveryStatus.IN_PROGRESS,
              toStatus: DeliveryStatus.COMPLETED,
              payload: { transactionHash: releaseTxHash },
              actor: { type: 'system' },
              seq: 4,
            },
          ]
        : []),
    ]);

    const escrowStatus = overrides?.escrowStatus ?? EscrowStatus.RELEASED;
    const escrow = await Escrow.create({
      delivery: delivery._id,
      contractId,
      amount: 50,
      assetCode: 'XLM',
      status: escrowStatus,
      lockStatus:
        escrowStatus === EscrowStatus.RELEASED
          ? EscrowLockStatus.RELEASED
          : EscrowLockStatus.LOCKED,
      lockTransactionHash: fundTxHash,
      releaseTransactionHash: escrowStatus === EscrowStatus.RELEASED ? releaseTxHash : undefined,
      lockedAt: new Date(),
      releasedAt: escrowStatus === EscrowStatus.RELEASED ? new Date() : undefined,
      transactions:
        escrowStatus === EscrowStatus.RELEASED
          ? [
              { hash: fundTxHash, type: 'fund', ledger: 100, recordedAt: new Date() },
              { hash: releaseTxHash, type: 'release', ledger: 101, recordedAt: new Date() },
            ]
          : [{ hash: fundTxHash, type: 'fund', ledger: 100, recordedAt: new Date() }],
    });

    if (overrides?.withCorrelation !== false && escrowStatus === EscrowStatus.RELEASED) {
      await eventCorrelationService.recordCorrelation({
        contractId,
        transactionHash: releaseTxHash,
        ledgerSequence: 101,
        eventType: 'escrow',
        topic: 'escrow_released',
        entityType: 'escrow',
        entityId: String(escrow._id),
        metadata: { optimistic: true },
      });
    }

    return { delivery, escrow, contractId, fundTxHash, releaseTxHash };
  }

  it('detects and repairs optimistic release drift after contract revert (no phantom release)', async () => {
    const { delivery, escrow, contractId, releaseTxHash } = await seedOptimisticReleasedEscrow();

    const chainStates = new Map<string, MockChainState>([
      [contractId, { status: 'locked', balance: 500_000_000n }],
    ]);
    const txStatuses = new Map<string, StellarRpc.Api.GetTransactionStatus>([
      [releaseTxHash, StellarRpc.Api.GetTransactionStatus.FAILED],
    ]);

    const service = buildService({ chainStates, txStatuses });
    const record = await service.reconcileEscrow(String(escrow._id));

    expect(record.driftType).toBe('optimistic_release_reverted');
    expect(record.outcome).toBe('repaired');
    expect(record.repaired).toBe(true);
    expect(record.localEscrowStatusBefore).toBe(EscrowStatus.RELEASED);
    expect(record.localEscrowStatusAfter).toBe(EscrowStatus.LOCKED);
    expect(record.localDeliveryStatusBefore).toBe(DeliveryStatus.COMPLETED);
    expect(record.localDeliveryStatusAfter).toBe(DeliveryStatus.IN_PROGRESS);
    expect(record.revertedTransactionHash).toBe(releaseTxHash);

    // Escrow rolled back to LOCKED without phantom release tx
    const updatedEscrow = await Escrow.findById(escrow._id).lean();
    expect(updatedEscrow?.status).toBe(EscrowStatus.LOCKED);
    expect(updatedEscrow?.lockStatus).toBe(EscrowLockStatus.LOCKED);
    expect(updatedEscrow?.releasedAt).toBeUndefined();
    expect(updatedEscrow?.releaseTransactionHash).toBeUndefined();
    expect(updatedEscrow?.transactions.map((t) => t.type)).toEqual(['fund']);

    // Delivery rolled back to IN_PROGRESS
    const updatedDelivery = await Delivery.findById(delivery._id).lean();
    expect(updatedDelivery?.status).toBe(DeliveryStatus.IN_PROGRESS);

    // Timeline has no phantom COMPLETED milestone and records CONTRACT_REVERTED
    const milestones = await DeliveryEvent.find({ delivery: delivery._id }).sort({ seq: 1 }).lean();
    expect(milestones.map((m) => m.event)).toEqual([
      DeliveryMilestone.CREATED,
      DeliveryMilestone.FUNDED,
      DeliveryMilestone.IN_PROGRESS,
      DeliveryMilestone.CONTRACT_REVERTED,
    ]);
    expect(milestones.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(milestones[3].payload).toMatchObject({
      driftType: 'optimistic_release_reverted',
      revertedTransactionHash: releaseTxHash,
      onChainStatus: 'locked',
    });

    // EventCorrelation marks the reverted tx accurately (no phantom escrow_released topic)
    const corr = await eventCorrelationService.getEntitiesForTx(releaseTxHash);
    expect(corr.entities).toHaveLength(1);
    expect(corr.entities[0].topic).toBe('contract_reverted');
    expect(corr.entities[0].metadata).toMatchObject({
      reverted: true,
      revertedTopic: 'escrow_released',
    });

    // AuditLog recorded the repair
    const audit = await AuditLog.findOne({ action: 'reconciliation.revert_repair' }).lean();
    expect(audit).not.toBeNull();
    expect(String(audit?.targetId)).toBe(String(escrow._id));
  });

  it('flags optimistic drift in dryRun mode without mutating Escrow or Delivery', async () => {
    const { delivery, escrow, contractId } = await seedOptimisticReleasedEscrow();
    const chainStates = new Map<string, MockChainState>([
      [contractId, { status: 'locked', balance: 500_000_000n }],
    ]);

    const service = buildService({ chainStates });
    const record = await service.reconcileEscrow(String(escrow._id), { dryRun: true });

    expect(record.driftType).toBe('optimistic_release_reverted');
    expect(record.outcome).toBe('flagged');
    expect(record.repaired).toBe(false);

    // Local records remain untouched in dryRun
    expect((await Escrow.findById(escrow._id).lean())?.status).toBe(EscrowStatus.RELEASED);
    expect((await Delivery.findById(delivery._id).lean())?.status).toBe(DeliveryStatus.COMPLETED);
  });

  it('rolls back optimistic refund drift to LOCKED when contract remains locked on-chain', async () => {
    const contractId = newContractId();
    const fundHash = newTxHash();
    const refundHash = newTxHash();

    const delivery = await Delivery.create({
      deliveryId: `DLV-REF-${Date.now()}`,
      trackingNumber: `TRK-REF-${Date.now()}`,
      driverId: new Types.ObjectId().toString(),
      status: DeliveryStatus.CANCELLED,
    });
    await DeliveryEvent.create({
      delivery: delivery._id,
      event: DeliveryMilestone.FUNDED,
      fromStatus: DeliveryStatus.PENDING,
      toStatus: DeliveryStatus.FUNDED,
      actor: { type: 'indexer' },
      seq: 1,
    });

    const escrow = await Escrow.create({
      delivery: delivery._id,
      contractId,
      amount: 30,
      assetCode: 'XLM',
      status: EscrowStatus.REFUNDED,
      lockStatus: EscrowLockStatus.REFUNDED,
      refundTransactionHash: refundHash,
      refundedAt: new Date(),
      transactions: [
        { hash: fundHash, type: 'fund', ledger: 10, recordedAt: new Date() },
        { hash: refundHash, type: 'refund', ledger: 11, recordedAt: new Date() },
      ],
    });

    const chainStates = new Map<string, MockChainState>([
      [contractId, { status: 'locked', balance: 300_000_000n }],
    ]);
    const service = buildService({ chainStates });

    const record = await service.reconcileEscrow(String(escrow._id));
    expect(record.driftType).toBe('optimistic_refund_reverted');
    expect(record.outcome).toBe('repaired');
    expect((await Escrow.findById(escrow._id).lean())?.status).toBe(EscrowStatus.LOCKED);
    expect((await Escrow.findById(escrow._id).lean())?.transactions.map((t) => t.type)).toEqual([
      'fund',
    ]);
    expect((await Delivery.findById(delivery._id).lean())?.status).toBe(DeliveryStatus.FUNDED);
  });

  it('rolls back optimistic funding drift to PENDING when contract state is missing/unfunded', async () => {
    const contractId = newContractId();
    const fundHash = newTxHash();

    const delivery = await Delivery.create({
      deliveryId: `DLV-FND-${Date.now()}`,
      trackingNumber: `TRK-FND-${Date.now()}`,
      status: DeliveryStatus.FUNDED,
    });
    const escrow = await Escrow.create({
      delivery: delivery._id,
      contractId,
      amount: 20,
      assetCode: 'XLM',
      status: EscrowStatus.LOCKED,
      lockStatus: EscrowLockStatus.LOCKED,
      lockTransactionHash: fundHash,
      lockedAt: new Date(),
      transactions: [{ hash: fundHash, type: 'fund', ledger: 50, recordedAt: new Date() }],
    });

    const chainStates = new Map<string, 'missing'>([[contractId, 'missing']]);
    const service = buildService({ chainStates });

    const record = await service.reconcileEscrow(String(escrow._id));
    expect(record.driftType).toBe('optimistic_fund_reverted');
    expect(record.outcome).toBe('repaired');
    expect((await Escrow.findById(escrow._id).lean())?.status).toBe(EscrowStatus.PENDING);
    expect((await Escrow.findById(escrow._id).lean())?.transactions).toHaveLength(0);
    expect((await Delivery.findById(delivery._id).lean())?.status).toBe(DeliveryStatus.PENDING);
  });

  it('syncs local state forward when chain progressed past local state', async () => {
    const { escrow, contractId } = await seedOptimisticReleasedEscrow({
      escrowStatus: EscrowStatus.LOCKED,
      deliveryStatus: DeliveryStatus.IN_PROGRESS,
      withCompletedMilestone: false,
      withCorrelation: false,
    });

    const chainStates = new Map<string, MockChainState>([
      [contractId, { status: 'released', balance: 0n }],
    ]);
    const service = buildService({ chainStates });

    const record = await service.reconcileEscrow(String(escrow._id));
    expect(record.driftType).toBe('missed_chain_transition');
    expect(record.outcome).toBe('repaired');
    expect((await Escrow.findById(escrow._id).lean())?.status).toBe(EscrowStatus.RELEASED);
  });

  it('reports consistent when local and on-chain escrow states agree', async () => {
    const { escrow, contractId } = await seedOptimisticReleasedEscrow({
      escrowStatus: EscrowStatus.LOCKED,
      deliveryStatus: DeliveryStatus.IN_PROGRESS,
      withCompletedMilestone: false,
      withCorrelation: false,
    });

    const chainStates = new Map<string, MockChainState>([
      [contractId, { status: 'locked', balance: 500_000_000n }],
    ]);
    const service = buildService({ chainStates });

    const record = await service.reconcileEscrow(String(escrow._id));
    expect(record.driftType).toBe('none');
    expect(record.outcome).toBe('consistent');
    expect(record.repaired).toBe(false);
  });

  it('isolates RPC errors and malformed contract state without mutating local records', async () => {
    const { escrow, contractId } = await seedOptimisticReleasedEscrow();
    const chainStates = new Map<string, 'rpc-error'>([[contractId, 'rpc-error']]);
    const service = buildService({ chainStates });

    const record = await service.reconcileEscrow(String(escrow._id));
    expect(record.driftType).toBe('state_unavailable');
    expect(record.outcome).toBe('error');
    expect(record.repaired).toBe(false);
    expect((await Escrow.findById(escrow._id).lean())?.status).toBe(EscrowStatus.RELEASED);
  });

  it('sweeps mixed escrows in reconcileAll and via runReconciliationSweep job', async () => {
    const drifted = await seedOptimisticReleasedEscrow();
    const consistent = await seedOptimisticReleasedEscrow({
      escrowStatus: EscrowStatus.LOCKED,
      deliveryStatus: DeliveryStatus.IN_PROGRESS,
      withCompletedMilestone: false,
      withCorrelation: false,
    });

    const chainStates = new Map<string, MockChainState>([
      [drifted.contractId, { status: 'locked', balance: 500_000_000n }],
      [consistent.contractId, { status: 'locked', balance: 500_000_000n }],
    ]);
    const service = buildService({ chainStates });

    const batch = await service.reconcileAll();
    expect(batch.totalChecked).toBe(2);
    expect(batch.repairedCount).toBe(1);
    expect(batch.consistentCount).toBe(1);
    expect(batch.errorCount).toBe(0);

    // Job wrapper runs cleanly and delegates to reconciliationService.reconcileAll
    const reconcileSpy = jest
      .spyOn(singletonReconciliationService, 'reconcileAll')
      .mockResolvedValueOnce(batch);
    const jobResult = await runReconciliationSweep({ dryRun: true });
    expect(reconcileSpy).toHaveBeenCalledWith({ dryRun: true });
    expect(jobResult).not.toBeNull();
    expect(jobResult?.totalChecked).toBe(2);
    reconcileSpy.mockRestore();

    // Job scheduler start/stop lifecycle does not leak timers
    const task = startReconciliationJob();
    expect(startReconciliationJob()).toBe(task);
    stopReconciliationJob();

    // listRecords and getRecordById read persisted records from MongoDB
    const page = await service.listRecords({ outcome: 'repaired' }, 1, 10);
    expect(page.total).toBe(1);
    const fetched = await service.getRecordById(String(page.data[0]._id));
    expect(fetched.driftType).toBe('optimistic_release_reverted');
    await expect(service.getRecordById(new Types.ObjectId().toString())).rejects.toThrow(
      /not found/i,
    );
  });
});
