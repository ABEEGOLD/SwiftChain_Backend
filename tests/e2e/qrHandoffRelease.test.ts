/**
 * E2E: QR handoff -> escrow release (#375).
 *
 * Drives the roadmap's recommended flow end to end against the interfaces
 * that exist on this base:
 *
 *   generate QR (GET /api/v1/deliveries/:id/qrcode + deliveryService)
 *     -> scan / verify handoff (POST /api/v1/deliveries/:id/handoff/verify)
 *     -> proof-of-delivery attestation (proofOfDeliveryService signed payload)
 *     -> completion submission (CompletionSubmissionPort, see below)
 *     -> escrow release (escrowService.releaseEscrow, PoD-guarded)
 *     -> on-chain verification (escrow_released synced back through the
 *        Soroban RPC seam via syncEscrowReleasedEvents)
 *
 * and asserts the escrow verification state reflects `released`, balances
 * move payer -> escrow contract -> driver stroop-exactly, and a replayed
 * scan cannot re-release.
 *
 * Sibling work is not on this base yet, so the flow is structured to bind
 * to it without reshaping the assertions:
 *   - #373 (backend-orchestrated completion submission) replaces the
 *     `CompletionSubmissionPort` implementation; the port's input/output
 *     (attestation hashes in, transaction hash + ledger out) is the seam.
 *   - #374 (PoD photo-hash attestation) is asserted through the existing
 *     signed payload: contentHash / photoHash / signature verification.
 *   - #376 (QR token lifecycle) is asserted through the existing
 *     single-use state: handoffTokenUsedAt + `reused` audit outcome.
 *
 * The always-on suite runs in-process: real Express routes, real services,
 * real MongoDB (MongoMemoryServer), real XDR contract events. Fakes sit
 * only at the infrastructure seams the codebase already exposes — the
 * Soroban RPC client (`setEscrowRpcClient`), the Redis lock, and the
 * storage driver. The live standalone-network suite is gated behind
 * `RUN_SOROBAN_E2E=true` (script `test:e2e:soroban`) plus the config
 * written by `scripts/soroban-standalone-setup.sh`, and skips cleanly
 * when either is absent.
 */

import crypto from 'crypto';
import fs from 'fs';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Keypair, nativeToScVal, rpc as StellarRpc, xdr } from '@stellar/stellar-sdk';
import deliveryRoutes from '../../src/routes/delivery.routes';
import errorHandler from '../../src/middleware/errorHandler';
import Delivery, { DeliveryStatus } from '../../src/models/Delivery';
import Escrow, { EscrowStatus } from '../../src/models/Escrow';
import AuditLog from '../../src/models/AuditLog';
import User from '../../src/models/User';
import env from '../../src/config/env';
import { deliveryService } from '../../src/services/delivery.service';
import { escrowService } from '../../src/services/escrow.service';
import { proofOfDeliveryService } from '../../src/services/proofOfDeliveryService';
import {
  handleEscrowFundedEvent,
  setEscrowRpcClient,
  syncEscrowReleasedEvents,
} from '../../src/indexer/escrowHandlers';
import type { ISorobanRpcClient } from '../../src/services/providers/sorobanRpcClient';
import { hashQrToken, verifyQrToken } from '../../src/utils/qrToken';
import { fromStroops, toStroops } from '../../src/utils/stroops';

jest.mock('../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../src/config/redis', () => ({
  __esModule: true,
  default: {},
  redisClient: { status: 'end' },
  getRedisClient: jest.fn(() => null),
  withLock: jest
    .fn()
    .mockImplementation(async (_resourceKey: string, fn: () => Promise<unknown>) => fn()),
}));

jest.mock('../../src/services/storage.service', () => ({
  getStorageDriver: jest.fn(() => ({
    upload: jest.fn(async (_buffer: Buffer, key: string) => ({
      key,
      url: `https://cdn.example.com/${key}`,
    })),
  })),
}));

const RUN_LIVE_CONTAINER_E2E = process.env.RUN_SOROBAN_E2E === 'true';
const CONFIG_PATH = process.env.SOROBAN_E2E_CONFIG ?? '/tmp/swiftchain-soroban-e2e.json';

const ESCROW_CONTRACT_ID = 'CQRHANDOFFRELEASEESCROWCONTRACT00000000000000000000000001';
const PAYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 21)).publicKey();
const DRIVER_ADDRESS = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 22)).publicKey();
/** 25.0500001 XLM — odd stroop tail so rounding drift cannot hide. */
const ESCROW_STROOPS = 250_500_001n;

// ─── Completion submission port (binds to #373 when it lands) ────────────────

interface CompletionSubmissionInput {
  deliveryId: string;
  escrowContractId: string;
  /** Hash of the consumed handoff QR token (#376 lifecycle evidence). */
  handoffTokenHash: string;
  /** SHA-256 of the proof-of-delivery photo (#374 attestation evidence). */
  photoHash: string;
}

interface CompletionSubmissionResult {
  transactionHash: string;
  ledger: number;
}

/**
 * The one step with no backend implementation on this base: submitting the
 * delivery completion on-chain so the escrow contract releases. #373's
 * backend-orchestrated submission implements this same port; until then
 * the fake chain below stands in at the RPC seam.
 */
interface CompletionSubmissionPort {
  submitCompletion(input: CompletionSubmissionInput): Promise<CompletionSubmissionResult>;
}

// ─── Fake Soroban escrow chain (RPC seam) ─────────────────────────────────────

/**
 * Stroop-exact escrow ledger emitting real XDR contract events in the
 * shapes `parseEscrowFundedEvent` / `parseEscrowResolutionEvent` consume,
 * and serving them back through `getEvents` so the release is verified
 * on-chain via the indexer's own sync path.
 */
class FakeSorobanEscrowChain
  implements CompletionSubmissionPort, Pick<ISorobanRpcClient, 'getEvents' | 'getLatestLedger'>
{
  private ledger = 20_000;
  private readonly balances = new Map<string, bigint>();
  private readonly events: StellarRpc.Api.EventResponse[] = [];
  private slot: {
    deliveryId: string;
    recipient: string;
    amountStroops: bigint;
    released: boolean;
  } | null = null;
  public readonly submissions: CompletionSubmissionInput[] = [];

  constructor(public readonly contractId: string) {}

  balanceOf(account: string): bigint {
    return this.balances.get(account) ?? 0n;
  }

  mint(to: string, amountStroops: bigint): void {
    this.balances.set(to, this.balanceOf(to) + amountStroops);
  }

  /** Lock funds payer -> contract and emit `escrow_funded`. */
  fundEscrow(params: {
    deliveryId: string;
    funder: string;
    recipient: string;
    amountStroops: bigint;
  }): StellarRpc.Api.EventResponse {
    if (this.balanceOf(params.funder) < params.amountStroops) {
      throw new Error('Insufficient balance to fund escrow');
    }
    this.balances.set(params.funder, this.balanceOf(params.funder) - params.amountStroops);
    this.balances.set(this.contractId, this.balanceOf(this.contractId) + params.amountStroops);
    this.slot = {
      deliveryId: params.deliveryId,
      recipient: params.recipient,
      amountStroops: params.amountStroops,
      released: false,
    };
    return this.emit('escrow_funded', params.deliveryId, {
      amount: params.amountStroops,
      asset: 'XLM',
      funded_by: params.funder,
    });
  }

  /**
   * Completion submission: the contract releases to the driver exactly
   * once. A replayed submission (e.g. from a replayed scan) is rejected
   * on-chain, so funds cannot move twice.
   */
  async submitCompletion(input: CompletionSubmissionInput): Promise<CompletionSubmissionResult> {
    if (!this.slot || this.slot.deliveryId !== input.deliveryId) {
      throw new Error(`No funded escrow for delivery ${input.deliveryId}`);
    }
    if (this.slot.released) {
      throw new Error('Escrow already released');
    }
    if (this.balanceOf(this.contractId) < this.slot.amountStroops) {
      throw new Error('Escrow contract underfunded');
    }
    this.submissions.push(input);
    this.balances.set(this.contractId, this.balanceOf(this.contractId) - this.slot.amountStroops);
    this.balances.set(
      this.slot.recipient,
      this.balanceOf(this.slot.recipient) + this.slot.amountStroops,
    );
    this.slot.released = true;

    const event = this.emit('escrow_released', this.contractId, {
      amount: this.slot.amountStroops,
      asset: 'XLM',
      recipient: this.slot.recipient,
      transaction_hash: '', // filled below, once the ledger is known
      ledger: 0,
      timestamp: Math.floor(Date.now() / 1000),
    });
    // The resolution parser reads transaction_hash/ledger from the payload,
    // so re-encode the value now that emit() has assigned them.
    event.value = nativeToScVal({
      amount: this.slot.amountStroops,
      asset: 'XLM',
      recipient: this.slot.recipient,
      transaction_hash: event.txHash,
      ledger: event.ledger,
      timestamp: Math.floor(Date.now() / 1000),
    });
    return { transactionHash: event.txHash, ledger: event.ledger };
  }

  async getEvents(
    req: Parameters<ISorobanRpcClient['getEvents']>[0],
  ): Promise<StellarRpc.Api.GetEventsResponse> {
    const startLedger = req.startLedger ?? 0;
    const events = this.events.filter((event) => event.ledger >= startLedger);
    return {
      events,
      latestLedger: this.ledger,
      cursor: `cursor-${this.ledger}`,
    } as unknown as StellarRpc.Api.GetEventsResponse;
  }

  async getLatestLedger(): Promise<StellarRpc.Api.GetLatestLedgerResponse> {
    return { sequence: this.ledger } as unknown as StellarRpc.Api.GetLatestLedgerResponse;
  }

  private emit(
    topic: string,
    topicValue: string,
    value: Record<string, unknown>,
  ): StellarRpc.Api.EventResponse {
    this.ledger += 1;
    const event = {
      id: `evt-${this.ledger}`,
      type: 'contract',
      ledger: this.ledger,
      ledgerClosedAt: new Date().toISOString(),
      contractId: this.contractId,
      txHash: `tx-${topic}-${this.ledger}`,
      topic: [xdr.ScVal.scvSymbol(topic), nativeToScVal(topicValue, { type: 'string' })],
      value: nativeToScVal(value),
      inSuccessfulContractCall: true,
      pagingToken: `evt-${this.ledger}`,
    } as unknown as StellarRpc.Api.EventResponse;
    this.events.push(event);
    return event;
  }
}

// ─── Flow orchestration under test ────────────────────────────────────────────

/**
 * Scan-verified + attested delivery -> completion submission -> escrow
 * release -> on-chain verification. Refuses to submit until the handoff
 * scan has been consumed and a valid PoD attestation is on record; this
 * ordering is what #373's backend orchestration will own.
 */
async function submitCompletionAndRelease(params: {
  deliveryId: string;
  chain: FakeSorobanEscrowChain;
}): Promise<CompletionSubmissionResult> {
  const delivery = await Delivery.findById(params.deliveryId)
    .select('+handoffTokenHash +handoffTokenUsedAt')
    .lean();
  if (!delivery) throw new Error('Delivery not found');
  if (!delivery.handoffTokenUsedAt || !delivery.handoffTokenHash) {
    throw new Error('Handoff QR scan has not been verified');
  }
  const proof = await proofOfDeliveryService.getProofOfDelivery(params.deliveryId);
  if (!proof || !proofOfDeliveryService.verifySignedPayload(proof)) {
    throw new Error('Proof-of-delivery attestation missing or invalid');
  }

  const submission = await params.chain.submitCompletion({
    deliveryId: params.deliveryId,
    escrowContractId: params.chain.contractId,
    handoffTokenHash: delivery.handoffTokenHash,
    photoHash: proof.contentHash,
  });

  // Record the release through the PoD-guarded service (completes the
  // delivery), then verify it back from chain events via the RPC seam.
  await escrowService.releaseEscrow({
    escrowId: params.chain.contractId,
    transactionHash: submission.transactionHash,
    ledger: submission.ledger,
    releasedBy: 'system',
  });
  const sync = await syncEscrowReleasedEvents(submission.ledger, params.chain.contractId);
  if (sync.processed !== 1) {
    throw new Error(`On-chain release verification failed: ${JSON.stringify(sync.results)}`);
  }
  return submission;
}

// ─── Suite ────────────────────────────────────────────────────────────────────

describe('E2E QR handoff to escrow release (#375)', () => {
  let mongoServer: MongoMemoryServer;
  let app: express.Express;
  let authToken: string;
  let driverUserId: string;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    // No User.init(): its schema declares the email index twice (unique +
    // plain) and init() rejects on the name conflict; create() still works.
    await Promise.all([Delivery.init(), Escrow.init(), AuditLog.init()]);

    app = express();
    app.use(express.json());
    app.use('/api/v1/deliveries', deliveryRoutes);
    app.use(errorHandler);

    const driver = await User.create({
      firstName: 'E2E',
      lastName: 'Driver',
      email: `qr-handoff-driver-${Date.now()}@example.com`,
      password: 'Password123!',
      role: 'driver',
    });
    driverUserId = driver.id;
    authToken = jwt.sign({ userId: driverUserId, role: 'driver' }, env.JWT_SECRET, {
      expiresIn: '1h',
    });
  }, 120_000);

  afterEach(async () => {
    await Promise.all([Delivery.deleteMany({}), Escrow.deleteMany({}), AuditLog.deleteMany({})]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  /** Funded escrow + in-progress delivery, ready for handoff. */
  const seedFundedDelivery = async (): Promise<{
    deliveryId: string;
    chain: FakeSorobanEscrowChain;
  }> => {
    const chain = new FakeSorobanEscrowChain(ESCROW_CONTRACT_ID);
    setEscrowRpcClient(chain as unknown as ISorobanRpcClient);

    const delivery = await Delivery.create({
      trackingNumber: `TRK-QR-${new mongoose.Types.ObjectId().toHexString().slice(-10)}`,
      status: DeliveryStatus.PENDING,
      escrowAmount: Number(ESCROW_STROOPS),
      escrowAsset: { code: 'XLM' },
    });
    const deliveryId = delivery.id;

    chain.mint(PAYER, toStroops(100));
    const fundEvent = chain.fundEscrow({
      deliveryId,
      funder: PAYER,
      recipient: DRIVER_ADDRESS,
      amountStroops: ESCROW_STROOPS,
    });
    const funded = await handleEscrowFundedEvent(fundEvent, ESCROW_CONTRACT_ID);
    expect(funded.status).toBe('processed');

    // Assignment + pickup: funded delivery goes in progress with our driver.
    await Delivery.updateOne(
      { _id: deliveryId },
      { $set: { status: DeliveryStatus.IN_PROGRESS, driverId: driverUserId } },
    );
    return { deliveryId, chain };
  };

  it('scan -> verify -> attest -> submit -> release moves funds; replayed scan cannot re-release', async () => {
    const { deliveryId, chain } = await seedFundedDelivery();

    // Balances after funding: payer debited, contract holds, driver empty.
    expect(chain.balanceOf(PAYER)).toBe(toStroops(100) - ESCROW_STROOPS);
    expect(chain.balanceOf(ESCROW_CONTRACT_ID)).toBe(ESCROW_STROOPS);
    expect(chain.balanceOf(DRIVER_ADDRESS)).toBe(0n);
    expect((await Escrow.findOne({ contractId: ESCROW_CONTRACT_ID }).lean())?.status).toBe(
      EscrowStatus.LOCKED,
    );

    // 1. Generate QR via the route: PNG returned, token never exposed.
    const qrRes = await request(app)
      .get(`/api/v1/deliveries/${deliveryId}/qrcode`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(qrRes.status).toBe(200);
    expect(qrRes.body.data.qrCode).toMatch(/^data:image\/png;base64,/);
    expect(qrRes.body.data.token).toBeUndefined();

    // The scanner reads { deliveryId, token } out of the QR payload; the
    // service return is that payload (regeneration supersedes the route's
    // token, latest hash wins). utils/qrToken verifies it independently.
    const { token, qrCode } = await deliveryService.generateHandoffQrCode(deliveryId);
    expect(qrCode).toMatch(/^data:image\/png;base64,/);
    expect(verifyQrToken(token).deliveryId).toBe(deliveryId);
    const issued = await Delivery.findById(deliveryId)
      .select('+handoffTokenHash +handoffTokenUsedAt')
      .lean();
    expect(issued?.handoffTokenHash).toBe(hashQrToken(token));
    expect(issued?.handoffTokenUsedAt).toBeUndefined();

    // 2. Scan: verify handoff over HTTP; token is consumed exactly once.
    const scanRes = await request(app)
      .post(`/api/v1/deliveries/${deliveryId}/handoff/verify`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ token });
    expect(scanRes.status).toBe(200);
    expect(scanRes.body.data).toMatchObject({ verified: true, deliveryId });
    const scanned = await Delivery.findById(deliveryId).select('+handoffTokenUsedAt').lean();
    expect(scanned?.handoffTokenUsedAt).toBeInstanceOf(Date);

    // 3. PoD attestation: photo hash is bound into the signed payload.
    const photo = Buffer.from('proof-of-delivery-photo-bytes');
    const photoHash = crypto.createHash('sha256').update(photo).digest('hex');
    await proofOfDeliveryService.uploadProofOfDelivery({
      deliveryId,
      uploadedBy: driverUserId,
      originalName: 'handoff.jpg',
      mimeType: 'image/jpeg',
      buffer: photo,
      sizeBytes: photo.length,
      latitude: 6.5244,
      longitude: 3.3792,
    });
    const proof = await proofOfDeliveryService.getProofOfDelivery(deliveryId);
    expect(proof?.contentHash).toBe(photoHash);
    expect(proof?.signedPayload?.payload).toMatchObject({
      schema: 'swiftchain.pod.v1',
      deliveryId,
      driverId: driverUserId,
      photoHash,
    });
    expect(proof && proofOfDeliveryService.verifySignedPayload(proof)).toBe(true);

    // 4+5. Completion submission, escrow release, on-chain verification.
    const submission = await submitCompletionAndRelease({ deliveryId, chain });
    expect(chain.submissions).toEqual([
      {
        deliveryId,
        escrowContractId: ESCROW_CONTRACT_ID,
        handoffTokenHash: hashQrToken(token),
        photoHash,
      },
    ]);

    // Funds moved contract -> driver, stroop-exact; payer untouched.
    expect(chain.balanceOf(PAYER)).toBe(toStroops(100) - ESCROW_STROOPS);
    expect(chain.balanceOf(ESCROW_CONTRACT_ID)).toBe(0n);
    expect(chain.balanceOf(DRIVER_ADDRESS)).toBe(ESCROW_STROOPS);
    expect(fromStroops(chain.balanceOf(DRIVER_ADDRESS))).toBe('25.0500001');

    // Escrow verification state reflects released, exactly one release tx
    // (the indexer sync of the same event did not double-record), and the
    // delivery completed.
    const escrow = await Escrow.findOne({ contractId: ESCROW_CONTRACT_ID }).lean();
    expect(escrow?.status).toBe(EscrowStatus.RELEASED);
    expect(escrow?.releasedAt).toBeInstanceOf(Date);
    expect(escrow?.transactions.map((tx) => tx.type)).toEqual(['fund', 'release']);
    expect(escrow?.transactions[1].hash).toBe(submission.transactionHash);
    expect(escrow?.transactions[1].ledger).toBe(submission.ledger);
    expect((await Delivery.findById(deliveryId).lean())?.status).toBe(DeliveryStatus.COMPLETED);

    // Audit trail shows the verified scan.
    const verifiedScans = await AuditLog.find({
      action: 'handoff.scan',
      'meta.tokenOutcome': 'verified',
    }).lean();
    expect(verifiedScans).toHaveLength(1);

    // 6. Replay: the same scan is rejected as reused...
    const replayRes = await request(app)
      .post(`/api/v1/deliveries/${deliveryId}/handoff/verify`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ token });
    expect(replayRes.status).toBe(409);
    const reusedScans = await AuditLog.find({
      action: 'handoff.scan',
      'meta.tokenOutcome': 'reused',
    }).lean();
    expect(reusedScans).toHaveLength(1);

    // ...a replayed completion submission is rejected on-chain...
    await expect(
      chain.submitCompletion({
        deliveryId,
        escrowContractId: ESCROW_CONTRACT_ID,
        handoffTokenHash: hashQrToken(token),
        photoHash,
      }),
    ).rejects.toThrow(/already released/);

    // ...re-syncing the release event and re-recording the same release
    // are idempotent no-ops, and a different release tx conflicts.
    const resync = await syncEscrowReleasedEvents(submission.ledger, ESCROW_CONTRACT_ID);
    expect(resync.processed).toBe(1);
    const rerecorded = await escrowService.releaseEscrow({
      escrowId: ESCROW_CONTRACT_ID,
      transactionHash: submission.transactionHash,
      ledger: submission.ledger,
      releasedBy: 'system',
    });
    expect(rerecorded.status).toBe(EscrowStatus.RELEASED);
    await expect(
      escrowService.releaseEscrow({
        escrowId: ESCROW_CONTRACT_ID,
        transactionHash: 'tx-second-release-attempt',
        releasedBy: 'system',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // Nothing moved twice.
    expect(chain.balanceOf(ESCROW_CONTRACT_ID)).toBe(0n);
    expect(chain.balanceOf(DRIVER_ADDRESS)).toBe(ESCROW_STROOPS);
    const finalEscrow = await Escrow.findOne({ contractId: ESCROW_CONTRACT_ID }).lean();
    expect(finalEscrow?.transactions.filter((tx) => tx.type === 'release')).toHaveLength(1);
  });

  it('refuses completion before scan + attestation, leaving escrow locked and balances untouched', async () => {
    const { deliveryId, chain } = await seedFundedDelivery();
    const { token } = await deliveryService.generateHandoffQrCode(deliveryId);

    // No scan yet, no proof yet.
    await expect(submitCompletionAndRelease({ deliveryId, chain })).rejects.toThrow(
      /scan has not been verified/,
    );

    // Scan verified, but still no PoD attestation: submission refused and
    // the PoD-guarded release rejects with 422.
    const scanRes = await request(app)
      .post(`/api/v1/deliveries/${deliveryId}/handoff/verify`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ token });
    expect(scanRes.status).toBe(200);
    await expect(submitCompletionAndRelease({ deliveryId, chain })).rejects.toThrow(
      /attestation missing or invalid/,
    );
    await expect(
      escrowService.releaseEscrow({
        escrowId: ESCROW_CONTRACT_ID,
        transactionHash: 'tx-release-without-proof',
        releasedBy: 'system',
      }),
    ).rejects.toMatchObject({ statusCode: 422 });

    expect(chain.submissions).toHaveLength(0);
    expect(chain.balanceOf(ESCROW_CONTRACT_ID)).toBe(ESCROW_STROOPS);
    expect(chain.balanceOf(DRIVER_ADDRESS)).toBe(0n);
    expect((await Escrow.findOne({ contractId: ESCROW_CONTRACT_ID }).lean())?.status).toBe(
      EscrowStatus.LOCKED,
    );
    expect((await Delivery.findById(deliveryId).lean())?.status).toBe(DeliveryStatus.IN_PROGRESS);
  });
});

// ─── Live standalone-network gate ─────────────────────────────────────────────

interface StandaloneConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contracts: { delivery: string; escrow: string; dispute: string; reputation: string };
}

const describeLive =
  RUN_LIVE_CONTAINER_E2E && fs.existsSync(CONFIG_PATH) ? describe : describe.skip;

describeLive('Live Soroban standalone QR handoff release E2E (#375)', () => {
  it('connects to the standalone RPC with escrow contract config for the live flow', async () => {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')) as StandaloneConfig;
    const server = new StellarRpc.Server(config.rpcUrl, { allowHttp: true });
    const latest = await server.getLatestLedger();

    expect(latest.sequence).toBeGreaterThan(0);
    expect(config.networkPassphrase).toContain('Standalone Network');
    expect(config.contracts.escrow).toMatch(/^C[A-Z2-7]{55}$/);
    expect(config.contracts.delivery).toMatch(/^C[A-Z2-7]{55}$/);
  });
});
