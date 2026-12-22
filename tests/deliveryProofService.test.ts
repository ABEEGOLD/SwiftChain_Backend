/**
 * On-chain completion submission on verified handoff (issue #373).
 *
 * Real in-memory MongoDB for Delivery/Escrow/DlqEntry/DeliveryEvent; the
 * Soroban submission seam is a fake RPC, so success, transient failure +
 * retry, and unrecoverable failure -> DLQ are exercised with no network.
 * Policy under test: a delivery is never marked completed locally without
 * confirmed on-chain success, and a replayed trigger never double-submits.
 */

import { Account, Keypair, Transaction } from '@stellar/stellar-sdk';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

// The default RPC client builds via EscrowTransactionBuilder, which reads
// the escrow contract id from stellar config.
jest.mock('../src/config/stellar', () => ({
  stellarConfig: {
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: 'Test SDF Network ; September 2015',
    network: 'testnet',
    timeoutMs: 10000,
    escrowContractId: 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K',
    escrowLockFunction: 'lock_escrow',
    escrowReleaseFunction: 'release_escrow',
    escrowRefundFunction: 'refund_escrow',
    baseFee: '100',
    transactionTimeoutSeconds: 300,
  },
  sorobanRpcClient: {},
  createSorobanRpcClient: jest.fn(),
}));

import Delivery, { DeliveryStatus } from '../src/models/Delivery';
import DeliveryEvent, { DeliveryMilestone } from '../src/models/DeliveryEvent';
import { DlqEntry } from '../src/models/DlqEntry';
import Escrow, { EscrowStatus } from '../src/models/Escrow';
import {
  CompletionSubmission,
  CompletionSubmissionInput,
  CompletionSubmissionRpcClient,
  DeliveryProofService,
  OnChainCompletionError,
  SorobanCompletionRpcClient,
} from '../src/services/deliveryProofService';
import type { ISorobanRpcClient } from '../src/services/providers/sorobanRpcClient';
import { verifyHandoffQr } from '../src/controllers/handoffController';
import { generateQrToken, hashQrToken } from '../src/utils/qrToken';

const signer = Keypair.random();
const RETRY_FAST = { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 };

type FakeRpc = CompletionSubmissionRpcClient & {
  submitCompletion: jest.Mock<Promise<CompletionSubmission>, [CompletionSubmissionInput]>;
};

const fakeRpc = (
  impl: (input: CompletionSubmissionInput, call: number) => Promise<CompletionSubmission>,
): FakeRpc => {
  let call = 0;
  return {
    submitCompletion: jest.fn((input: CompletionSubmissionInput) => {
      call += 1;
      return impl(input, call);
    }),
  };
};

const makeService = (
  rpc: FakeRpc,
  emit = jest.fn().mockResolvedValue(undefined),
): { service: DeliveryProofService; emit: jest.Mock } => ({
  service: new DeliveryProofService({
    rpc,
    signerSecret: () => signer.secret(),
    emitCompletedMilestone: emit,
  }),
  emit,
});

/** Seed an in-progress delivery with a verified handoff and a locked escrow. */
const seedDelivery = async (): Promise<{ deliveryId: string; escrowReference: string }> => {
  const delivery = await Delivery.create({
    deliveryId: `DEL-${new Types.ObjectId().toHexString()}`,
    userId: new Types.ObjectId().toHexString(),
    driverId: new Types.ObjectId().toHexString(),
    status: DeliveryStatus.IN_PROGRESS,
    escrowAmount: 10,
    handoffTokenHash: 'hash',
    handoffTokenExpiresAt: new Date(Date.now() + 60_000),
    handoffTokenUsedAt: new Date(),
  });
  await Escrow.create({
    delivery: delivery._id,
    status: EscrowStatus.LOCKED,
    lockStatus: 'locked',
    amount: 10,
    assetCode: 'XLM',
  });
  return { deliveryId: String(delivery._id), escrowReference: delivery.deliveryId as string };
};

describe('deliveryProofService on-chain completion (#373)', () => {
  let mongod: MongoMemoryServer;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await Promise.all([Delivery.init(), Escrow.init(), DlqEntry.init(), DeliveryEvent.init()]);
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  }, 30_000);

  afterEach(async () => {
    await Promise.all([
      Delivery.deleteMany({}),
      Escrow.deleteMany({}),
      DlqEntry.deleteMany({}),
      DeliveryEvent.deleteMany({}),
    ]);
  });

  it('submits on verified handoff, then completes locally with timeline correlation', async () => {
    const { deliveryId, escrowReference } = await seedDelivery();
    const rpc = fakeRpc(async () => ({ transactionHash: 'tx-success', ledger: 4242 }));
    const { service, emit } = makeService(rpc);

    const result = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);

    expect(result).toMatchObject({
      outcome: 'completed',
      transactionHash: 'tx-success',
      ledger: 4242,
      attempts: 1,
    });
    expect(rpc.submitCompletion).toHaveBeenCalledTimes(1);
    expect(rpc.submitCompletion.mock.calls[0][0]).toMatchObject({
      deliveryId,
      escrowReference,
    });
    expect(rpc.submitCompletion.mock.calls[0][0].signer.publicKey()).toBe(signer.publicKey());

    const delivery = await Delivery.findById(deliveryId).lean();
    expect(delivery?.status).toBe(DeliveryStatus.COMPLETED);
    expect(delivery?.onChainCompletion).toMatchObject({
      status: 'completed',
      transactionHash: 'tx-success',
      ledger: 4242,
    });

    const escrow = await Escrow.findOne({ delivery: deliveryId }).lean();
    expect(escrow?.status).toBe(EscrowStatus.RELEASED);
    expect(escrow?.releaseTransactionHash).toBe('tx-success');
    expect(escrow?.transactions).toEqual([
      expect.objectContaining({ hash: 'tx-success', type: 'release', ledger: 4242 }),
    ]);

    // Activity timeline + notifications ride the completed milestone fan-out,
    // correlated by transaction hash.
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][1]).toMatchObject({
      source: 'handoff_qr',
      escrowReference,
      transactionHash: 'tx-success',
      ledger: 4242,
    });
    expect(await DlqEntry.countDocuments()).toBe(0);
  });

  it('records the completed milestone in the real DeliveryEvent timeline', async () => {
    const { deliveryId } = await seedDelivery();
    const rpc = fakeRpc(async () => ({ transactionHash: 'tx-timeline', ledger: 77 }));
    // No injected emitter: exercises deliveryService.emitMilestone for real.
    const service = new DeliveryProofService({ rpc, signerSecret: () => signer.secret() });

    const result = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);

    expect(result.outcome).toBe('completed');
    const events = await DeliveryEvent.find({ delivery: deliveryId }).lean();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: DeliveryMilestone.COMPLETED,
      fromStatus: DeliveryStatus.IN_PROGRESS,
      toStatus: DeliveryStatus.COMPLETED,
      payload: expect.objectContaining({ transactionHash: 'tx-timeline', ledger: 77 }),
    });
  });

  it('retries transient failures with backoff and completes on recovery', async () => {
    const { deliveryId } = await seedDelivery();
    const rpc = fakeRpc(async (_input, call) => {
      if (call < 3) {
        const error = new Error('connect ECONNRESET') as NodeJS.ErrnoException;
        error.code = 'ECONNRESET';
        throw error;
      }
      return { transactionHash: 'tx-after-retry', ledger: 99 };
    });
    const { service } = makeService(rpc);

    const result = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);

    expect(result).toMatchObject({ outcome: 'completed', attempts: 3 });
    expect(rpc.submitCompletion).toHaveBeenCalledTimes(3);
    const delivery = await Delivery.findById(deliveryId).lean();
    expect(delivery?.status).toBe(DeliveryStatus.COMPLETED);
    expect(await DlqEntry.countDocuments()).toBe(0);
  });

  it('escalates unrecoverable failure to the DLQ and never completes locally', async () => {
    const { deliveryId, escrowReference } = await seedDelivery();
    const rpc = fakeRpc(async () => {
      throw new OnChainCompletionError('Escrow already released on-chain.', {
        retryable: false,
      });
    });
    const { service, emit } = makeService(rpc);

    const result = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);

    expect(result).toMatchObject({ outcome: 'dlq', attempts: 1 });
    expect(rpc.submitCompletion).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();

    const delivery = await Delivery.findById(deliveryId).lean();
    expect(delivery?.status).toBe(DeliveryStatus.IN_PROGRESS);
    expect(delivery?.onChainCompletion?.status).toBe('dlq');
    expect(delivery?.onChainCompletion?.dlqEntryId).toBe(result.dlqEntryId);

    const entries = await DlqEntry.find({}).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0].payload).toMatchObject({
      type: 'delivery-completion',
      deliveryId,
      escrowReference,
      attempts: 1,
    });
    expect(entries[0].errorReason).toContain('already released');
    // The signer secret must never reach the DLQ payload.
    expect(JSON.stringify(entries[0].payload)).not.toContain(signer.secret());
  });

  it('escalates to the DLQ after transient failures exhaust the retry budget', async () => {
    const { deliveryId } = await seedDelivery();
    const rpc = fakeRpc(async () => {
      throw new Error('503 Service Unavailable');
    });
    const { service } = makeService(rpc);

    const result = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);

    expect(result).toMatchObject({ outcome: 'dlq', attempts: 3 });
    expect(rpc.submitCompletion).toHaveBeenCalledTimes(3);
    const delivery = await Delivery.findById(deliveryId).lean();
    expect(delivery?.status).toBe(DeliveryStatus.IN_PROGRESS);
    expect(await DlqEntry.countDocuments()).toBe(1);
  });

  it('does not double-submit on a replayed trigger after completion', async () => {
    const { deliveryId } = await seedDelivery();
    const rpc = fakeRpc(async () => ({ transactionHash: 'tx-once', ledger: 1 }));
    const { service } = makeService(rpc);

    const first = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);
    const replay = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);

    expect(first.outcome).toBe('completed');
    expect(replay).toMatchObject({ outcome: 'already-completed', transactionHash: 'tx-once' });
    expect(rpc.submitCompletion).toHaveBeenCalledTimes(1);
  });

  it('does not double-submit under concurrent triggers', async () => {
    const { deliveryId } = await seedDelivery();
    const rpc = fakeRpc(
      () =>
        new Promise<CompletionSubmission>((resolve) =>
          setTimeout(() => resolve({ transactionHash: 'tx-concurrent', ledger: 2 }), 25),
        ),
    );
    const { service } = makeService(rpc);

    const results = await Promise.all([
      service.submitOnChainCompletion(deliveryId, RETRY_FAST),
      service.submitOnChainCompletion(deliveryId, RETRY_FAST),
    ]);

    expect(rpc.submitCompletion).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.outcome).sort()).toEqual(['completed', 'in-flight']);
  });

  it('a DLQ retry re-drives the submission and completes', async () => {
    const { deliveryId } = await seedDelivery();
    const failing = fakeRpc(async () => {
      throw new OnChainCompletionError('RPC rejected the release.', { retryable: false });
    });
    const first = await makeService(failing).service.submitOnChainCompletion(
      deliveryId,
      RETRY_FAST,
    );
    expect(first.outcome).toBe('dlq');

    const recovering = fakeRpc(async () => ({ transactionHash: 'tx-dlq-retry', ledger: 3 }));
    const second = await makeService(recovering).service.submitOnChainCompletion(
      deliveryId,
      RETRY_FAST,
    );

    expect(second).toMatchObject({ outcome: 'completed', transactionHash: 'tx-dlq-retry' });
    const delivery = await Delivery.findById(deliveryId).lean();
    expect(delivery?.status).toBe(DeliveryStatus.COMPLETED);
  });

  it('never auto-resubmits an ambiguous outcome recorded with a hash', async () => {
    const { deliveryId } = await seedDelivery();
    const rpc = fakeRpc(async () => {
      throw new OnChainCompletionError('Submission timed out; verify by hash.', {
        retryable: false,
        transactionHash: 'tx-maybe-landed',
      });
    });
    const { service } = makeService(rpc);

    const first = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);
    const replay = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);

    expect(first).toMatchObject({ outcome: 'dlq', transactionHash: 'tx-maybe-landed' });
    expect(replay).toMatchObject({ outcome: 'dlq', transactionHash: 'tx-maybe-landed' });
    expect(rpc.submitCompletion).toHaveBeenCalledTimes(1);
    const delivery = await Delivery.findById(deliveryId).lean();
    expect(delivery?.status).toBe(DeliveryStatus.IN_PROGRESS);
  });

  it('escalates to the DLQ when no backend signer is configured', async () => {
    const { deliveryId } = await seedDelivery();
    const rpc = fakeRpc(async () => ({ transactionHash: 'tx-never', ledger: 1 }));
    const service = new DeliveryProofService({
      rpc,
      signerSecret: () => undefined,
      emitCompletedMilestone: jest.fn(),
    });

    const result = await service.submitOnChainCompletion(deliveryId, RETRY_FAST);

    expect(result.outcome).toBe('dlq');
    expect(result.error).toContain('DELIVERY_COMPLETION_SIGNER_SECRET');
    expect(rpc.submitCompletion).not.toHaveBeenCalled();
    const delivery = await Delivery.findById(deliveryId).lean();
    expect(delivery?.status).toBe(DeliveryStatus.IN_PROGRESS);
  });

  it('refuses to submit before the handoff is verified', async () => {
    const delivery = await Delivery.create({
      deliveryId: `DEL-${new Types.ObjectId().toHexString()}`,
      status: DeliveryStatus.IN_PROGRESS,
      escrowAmount: 10,
    });
    const rpc = fakeRpc(async () => ({ transactionHash: 'tx-never', ledger: 1 }));
    const { service } = makeService(rpc);

    await expect(service.submitOnChainCompletion(String(delivery._id), RETRY_FAST)).rejects.toThrow(
      'verified handoff',
    );
    expect(rpc.submitCompletion).not.toHaveBeenCalled();
  });

  it('verifyHandoffQr triggers completion without undoing verification on failure', async () => {
    // No DELIVERY_COMPLETION_SIGNER_SECRET in the test env: the submission
    // escalates to the DLQ, but the verified handoff still succeeds and the
    // delivery stays in_progress (never completed locally).
    const delivery = await Delivery.create({
      deliveryId: `DEL-${new Types.ObjectId().toHexString()}`,
      status: DeliveryStatus.IN_PROGRESS,
      escrowAmount: 10,
    });
    await Escrow.create({
      delivery: delivery._id,
      status: EscrowStatus.LOCKED,
      lockStatus: 'locked',
      amount: 10,
      assetCode: 'XLM',
    });
    const deliveryId = String(delivery._id);
    const token = generateQrToken(deliveryId);
    await Delivery.updateOne(
      { _id: delivery._id },
      {
        $set: {
          handoffTokenHash: hashQrToken(token),
          handoffTokenExpiresAt: new Date(Date.now() + 60_000),
        },
      },
    );

    const callVerify = async (): Promise<{
      status: number;
      body: { data?: { verified: boolean; onChainCompletion: { outcome: string } } };
      error?: unknown;
    }> => {
      let status = 0;
      let body: { data?: { verified: boolean; onChainCompletion: { outcome: string } } } = {};
      let error: unknown;
      const req = {
        body: { token },
        params: { id: deliveryId },
        headers: { 'user-agent': 'jest' },
        ip: '127.0.0.1',
      };
      const res = {
        status: (code: number) => {
          status = code;
          return res;
        },
        json: (payload: typeof body) => {
          body = payload;
          return res;
        },
      };
      await verifyHandoffQr(
        req as never,
        res as never,
        ((err: unknown) => {
          error = err;
        }) as never,
      );
      return { status, body, error };
    };

    const first = await callVerify();
    expect(first.error).toBeUndefined();
    expect(first.status).toBe(200);
    expect(first.body.data?.verified).toBe(true);
    expect(first.body.data?.onChainCompletion.outcome).toBe('dlq');

    const after = await Delivery.findById(deliveryId).select('+handoffTokenUsedAt').lean();
    expect(after?.status).toBe(DeliveryStatus.IN_PROGRESS);
    expect(after?.handoffTokenUsedAt).toBeInstanceOf(Date);
    expect(await DlqEntry.countDocuments()).toBe(1);

    // Replayed verification is rejected and does not re-trigger submission.
    const replay = await callVerify();
    expect(replay.error).toBeInstanceOf(Error);
    expect(await DlqEntry.countDocuments()).toBe(1);
  });

  describe('SorobanCompletionRpcClient (default seam)', () => {
    const fakeSorobanClient = (overrides: Partial<ISorobanRpcClient>): ISorobanRpcClient =>
      ({
        getAccount: jest.fn(async (address: string) => new Account(address, '100')),
        prepareTransaction: jest.fn(async (tx: Transaction) => tx),
        sendTransaction: jest.fn(async () => ({
          status: 'PENDING',
          hash: 'tx-default-client',
          latestLedger: 10,
          latestLedgerCloseTime: 0,
        })),
        getTransaction: jest.fn(async () => ({ status: 'SUCCESS', ledger: 555 })),
        ...overrides,
      }) as unknown as ISorobanRpcClient;

    it('builds the release via the escrow builder, signs, submits and confirms', async () => {
      const client = fakeSorobanClient({});
      const rpc = new SorobanCompletionRpcClient(client, 0);

      const result = await rpc.submitCompletion({
        deliveryId: new Types.ObjectId().toHexString(),
        escrowReference: 'DEL-123',
        signer,
      });

      expect(result).toEqual({ transactionHash: 'tx-default-client', ledger: 555 });
      const sentTx = (client.sendTransaction as jest.Mock).mock.calls[0][0] as Transaction;
      expect(sentTx.source).toBe(signer.publicKey());
      expect(sentTx.signatures.length).toBeGreaterThan(0);
    });

    it('marks a submission timeout ambiguous and non-retryable, with the hash', async () => {
      const client = fakeSorobanClient({
        sendTransaction: jest.fn(async () => {
          throw new Error('request timeout');
        }) as ISorobanRpcClient['sendTransaction'],
      });
      const rpc = new SorobanCompletionRpcClient(client, 0);

      const error = await rpc
        .submitCompletion({
          deliveryId: new Types.ObjectId().toHexString(),
          escrowReference: 'DEL-123',
          signer,
        })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(OnChainCompletionError);
      expect((error as OnChainCompletionError).retryable).toBe(false);
      expect((error as OnChainCompletionError).transactionHash).toMatch(/^[0-9a-f]{64}$/);
    });
  });
});
