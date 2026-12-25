import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Delivery from '../../../src/models/Delivery';
import Escrow, { EscrowStatus, IEscrow } from '../../../src/models/Escrow';
import { IndexerStatus } from '../../../src/models/IndexerStatus';
import { stellarConfig } from '../../../src/config/stellar';
import { EscrowVerificationService } from '../../../src/services/escrowVerificationService';
import type { EscrowBalanceVerifier } from '../../../src/services/escrowBalanceVerifier';
import { webhookService } from '../../../src/services/webhookService';
import type { rpc as StellarRpc } from '@stellar/stellar-sdk';

/** The comparison outcome when no contract balance could be read. */
const UNAVAILABLE_BALANCE_CHECK = {
  balanceMatch: 'unavailable' as const,
  onChainBalance: null,
  localBalance: null,
  balanceReason: null,
};

describe('EscrowVerificationService', () => {
  let mongod: MongoMemoryServer;
  let service: EscrowVerificationService;
  let escrow: IEscrow;
  let requesterId: string;
  let latestLedger: jest.Mock<Promise<StellarRpc.Api.GetLatestLedgerResponse>, []>;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await Promise.all([Delivery.init(), Escrow.init(), IndexerStatus.init()]);
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  }, 30_000);

  beforeEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([
      Delivery.deleteMany({}),
      Escrow.deleteMany({}),
      IndexerStatus.deleteMany({}),
    ]);

    latestLedger = jest.fn().mockResolvedValue({
      id: 'test-ledger',
      sequence: 110,
      protocolVersion: '20',
    });
    service = new EscrowVerificationService(
      undefined,
      undefined,
      undefined,
      { getLatestLedger: latestLedger },
      'test-signing-secret-that-is-at-least-thirty-two-characters',
      () => new Date('2025-01-01T00:00:00.000Z'),
      undefined,
      // Stubbed so the DTO assertion does not depend on whether a Soroban RPC
      // node happens to be reachable from the test process (#349).
      { check: jest.fn().mockResolvedValue(UNAVAILABLE_BALANCE_CHECK) } as unknown as
        EscrowBalanceVerifier,
    );

    const sender = new Types.ObjectId();
    requesterId = sender.toString();
    const delivery = await Delivery.create({
      sender,
      userId: sender.toString(),
      deliveryId: `delivery-${new Types.ObjectId().toString()}`,
    });
    escrow = await Escrow.create({
      delivery: delivery._id,
      status: EscrowStatus.LOCKED,
      amount: 125.5,
      assetCode: 'XLM',
      lockTransactionHash: 'a'.repeat(64),
      lockedAt: new Date('2024-12-31T23:00:00.000Z'),
      transactions: [
        {
          hash: 'a'.repeat(64),
          type: 'fund',
          ledger: 105,
          recordedAt: new Date('2024-12-31T23:00:00.000Z'),
        },
      ],
    });
    await IndexerStatus.create({
      network: stellarConfig.network,
      lastProcessedLedger: 120,
      lastProcessedAt: new Date(),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('marks a lagging RPC proof stale and withholds its attestation', async () => {
    const dispatch = jest.spyOn(webhookService, 'dispatchEscrowEvent').mockResolvedValue(undefined);
    const response = await service.getByEscrowId(escrow.id, {
      id: requesterId,
      role: 'user',
    });

    expect(response.stale).toBe(true);
    expect(response.attestation).toBeNull();
    expect(response.proof.ledger).toBe(105);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('clears stale after RPC catches up and signs the canonical DTO', async () => {
    const dispatch = jest.spyOn(webhookService, 'dispatchEscrowEvent').mockResolvedValue(undefined);
    latestLedger.mockResolvedValue({
      id: 'test-ledger',
      sequence: 121,
      protocolVersion: '20',
    });

    const response = await service.getByContractId(escrow.contractId as string, {
      id: requesterId,
      role: 'user',
    });

    expect(response.stale).toBe(false);
    expect(response.attestation).toEqual(
      expect.objectContaining({ algorithm: 'HMAC-SHA256', signature: expect.any(String) }),
    );
    expect(response).toStrictEqual(
      expect.objectContaining({
        version: '1.1',
        proof: expect.objectContaining({ ledger: 105 }),
        balances: {
          amount: 125.5,
          assetCode: 'XLM',
          assetIssuer: null,
          ...UNAVAILABLE_BALANCE_CHECK,
        },
      }),
    );
    expect(Object.keys(response).sort()).toEqual(
      ['attestation', 'balances', 'proof', 'stale', 'status', 'timestamps', 'version'].sort(),
    );
    expect(dispatch).toHaveBeenCalledWith(
      expect.any(Object),
      String(escrow._id),
      'locked',
      response.proof,
      false,
      response,
    );
  });

  it('returns a structured service-unavailable error when RPC is unreachable', async () => {
    latestLedger.mockRejectedValue(new Error('connection refused'));

    await expect(
      service.getByDeliveryId(String(escrow.delivery), {
        id: requesterId,
        role: 'user',
      }),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'ESCROW_RPC_UNAVAILABLE',
    });
  });
});
