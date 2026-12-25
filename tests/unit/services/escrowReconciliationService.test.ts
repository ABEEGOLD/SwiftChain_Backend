/**
 * Unit/integration tests for EscrowReconciliationService (#347).
 *
 * Exercises drift detection, terminal-race handling, non-destructive
 * behaviour, safe idempotent repairs, the scheduled job sweep, and the admin
 * endpoints against a real in-memory MongoDB and real ContractStateService XDR
 * decoding backed by a deterministic fake Soroban RPC client.
 */

import { randomBytes } from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import app from '../../../src/app';
import { withLocks } from '../../../src/config/redis';
import AuditLog from '../../../src/models/AuditLog';
import Escrow, { EscrowStatus, IEscrow } from '../../../src/models/Escrow';
import User from '../../../src/models/User';
import { UserRole, UserStatus } from '../../../src/interfaces/IUser';
import { auditLogRepository } from '../../../src/repositories/AuditLogRepository';
import { escrowRepository } from '../../../src/repositories/EscrowRepository';
import {
  ContractStateService,
  createContractDataLedgerKey,
} from '../../../src/services/contractStateService';
import {
  ACTIVE_RECONCILIATION_STATUSES,
  EscrowReconciliationService,
  escrowReconciliationService,
  ReconciliationBatchResult,
} from '../../../src/services/escrowReconciliationService';
import { runEscrowReconciliationSweep } from '../../../src/jobs/escrowReconciliationJob';
import {
  startEscrowReconciliationJob,
  stopEscrowReconciliationJob,
} from '../../../src/jobs/escrowReconciliationJob';
import type { ISorobanRpcClient } from '../../../src/services/providers/sorobanRpcClient';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../../src/config/database', () => ({
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
  waitForActiveTransactions: jest.fn(),
}));

jest.mock('../../../src/config/redis', () => ({
  withLock: jest.fn(async (_resource: string, fn: () => Promise<unknown>) => fn()),
  withLocks: jest.fn(async (_resources: string[], fn: () => Promise<unknown>) => fn()),
  redisClient: {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    quit: jest.fn(),
  },
  redlock: { on: jest.fn() },
}));

const mockedWithLocks = withLocks as unknown as jest.Mock;

type FakeEntry =
  | { status: string; balance: number | string; lastModifiedLedgerSeq?: number }
  | 'missing'
  | 'rpc-error'
  | 'malformed';

const stateKey = (contractId: string): string =>
  createContractDataLedgerKey(contractId, xdr.ScVal.scvSymbol('state')).toXDR('base64');

const newContractId = (): string => StrKey.encodeContract(randomBytes(32));

function createFakeRpcClient(entries: Map<string, FakeEntry>): ISorobanRpcClient {
  const byXdrKey = new Map<string, FakeEntry>();
  for (const [contractId, entry] of entries.entries()) {
    byXdrKey.set(stateKey(contractId), entry);
  }

  return {
    getLedgerEntries: jest.fn(async (...keys: xdr.LedgerKey[]) => {
      const entry = byXdrKey.get(keys[0].toXDR('base64'));
      if (entry === undefined || entry === 'missing') {
        return { entries: [], latestLedger: 500 };
      }
      if (entry === 'rpc-error') {
        throw new Error('Soroban RPC unavailable');
      }
      const value =
        entry === 'malformed'
          ? { status: 'locked' }
          : { status: entry.status, balance: BigInt(entry.balance) };
      const lastModifiedLedgerSeq = entry !== 'malformed' ? entry.lastModifiedLedgerSeq : undefined;
      return {
        entries: [
          {
            ...(lastModifiedLedgerSeq !== undefined ? { lastModifiedLedgerSeq } : {}),
            val: {
              contractData: () => ({ val: () => nativeToScVal(value) }),
            } as unknown as xdr.LedgerEntryData,
          },
        ],
        latestLedger: 500,
      };
    }),
  } as unknown as ISorobanRpcClient;
}

function buildService(entries: Record<string, FakeEntry> = {}): EscrowReconciliationService {
  const entryMap = new Map<string, FakeEntry>(Object.entries(entries));
  const rpcClient = createFakeRpcClient(entryMap);
  const contractState = new ContractStateService(rpcClient, 0);
  return new EscrowReconciliationService({ contractStateService: contractState });
}

async function seedEscrow(
  overrides: Partial<{
    contractId: string;
    status: EscrowStatus;
    amount: number;
    lastSyncedLedger: number;
    delivery: Types.ObjectId;
  }> = {},
): Promise<IEscrow> {
  return Escrow.create({
    delivery: overrides.delivery ?? new Types.ObjectId(),
    amount: overrides.amount ?? 100,
    assetCode: 'XLM',
    status: overrides.status ?? EscrowStatus.LOCKED,
    ...(overrides.contractId !== undefined ? { contractId: overrides.contractId } : {}),
    ...(overrides.lastSyncedLedger !== undefined
      ? { lastSyncedLedger: overrides.lastSyncedLedger }
      : {}),
  });
}

const JWT_SECRET = process.env.JWT_SECRET as string;
const signToken = (userId: string): string => jwt.sign({ userId }, JWT_SECRET, { expiresIn: '1h' });

async function createUser(role: UserRole): Promise<InstanceType<typeof User>> {
  return User.create({
    firstName: 'Recon',
    lastName: 'Tester',
    email: `recon-${Date.now()}-${Math.random()}@example.com`,
    password: 'Password123!',
    role,
    status: UserStatus.ACTIVE,
  });
}

describe('EscrowReconciliationService (#347)', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([Escrow.init(), AuditLog.init()]);
  }, 120_000);

  beforeEach(() => {
    mockedWithLocks.mockImplementation(async (_resources: string[], fn: () => Promise<unknown>) =>
      fn(),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    await Promise.all([Escrow.deleteMany({}), AuditLog.deleteMany({}), User.deleteMany({})]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  // ── Drift detection ─────────────────────────────────────────────────────────

  it('flags status drift as mismatch without mutating the escrow', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.LOCKED,
      amount: 100,
      lastSyncedLedger: 10,
    });
    const service = buildService({
      [contractId]: { status: 'refunded', balance: 0, lastModifiedLedgerSeq: 99 },
    });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('mismatch');
    expect(result.driftFields).toEqual(['status', 'balance', 'ledger']);
    expect(result.localStatus).toBe(EscrowStatus.LOCKED);
    expect(result.onChainStatus).toBe('refunded');
    expect(result.onChainBalance).toBe('0');
    expect(result.auditLogId).toBeDefined();

    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.status).toBe(EscrowStatus.LOCKED);
    expect(unchanged?.amount).toBe(100);
    expect(unchanged?.lastSyncedLedger).toBe(10);

    const audit = await AuditLog.findOne({ action: 'escrow.reconciliation.mismatch' }).lean();
    expect(audit).not.toBeNull();
    expect(String(audit?.targetId)).toBe(String(escrow._id));
    expect(audit?.targetType).toBe('Escrow');
    expect((audit?.meta as Record<string, unknown>).outcome).toBe('mismatch');
    expect((audit?.meta as Record<string, unknown>).driftFields).toEqual([
      'status',
      'balance',
      'ledger',
    ]);
  });

  it('flags unrecognized on-chain status as mismatch without writes to escrow', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({ contractId, status: EscrowStatus.LOCKED, amount: 100 });
    const service = buildService({
      [contractId]: { status: 'mystery_state', balance: 1_000_000_000 },
    });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('mismatch');
    expect(result.driftFields).toEqual(['status']);
    expect(result.onChainStatus).toBe('mystery_state');
    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.status).toBe(EscrowStatus.LOCKED);
    expect(unchanged?.amount).toBe(100);
    expect(await AuditLog.countDocuments({ action: 'escrow.reconciliation.mismatch' })).toBe(1);
  });

  // ── Safe auto-repair ────────────────────────────────────────────────────────

  it('auto-repairs balance drift while leaving status untouched', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.LOCKED,
      amount: 100,
      lastSyncedLedger: 42,
    });
    // 150.25 in stroops.
    const service = buildService({
      [contractId]: { status: 'locked', balance: 1_502_500_000, lastModifiedLedgerSeq: 42 },
    });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('repaired');
    expect(result.driftFields).toEqual(['balance']);
    expect(result.repairedFields).toEqual(['amount']);
    expect(result.localAmount).toBe(100);
    expect(result.onChainBalance).toBe('1502500000');

    const updated = await Escrow.findById(escrow._id).lean();
    expect(updated?.status).toBe(EscrowStatus.LOCKED);
    expect(updated?.amount).toBe(150.25);
    expect(updated?.lastSyncedLedger).toBe(42);

    const audit = await AuditLog.findOne({ action: 'escrow.reconciliation.repaired' }).lean();
    expect(audit).not.toBeNull();
    expect((audit?.meta as Record<string, unknown>).repairedFields).toEqual(['amount']);
    expect((audit?.meta as Record<string, unknown>).outcome).toBe('repaired');
  });

  it('auto-repairs only the forward ledger reference when balance already matches', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.LOCKED,
      amount: 25,
      lastSyncedLedger: 5,
    });
    // 25 XLM = 250_000_000 stroops.
    const service = buildService({
      [contractId]: { status: 'locked', balance: 250_000_000, lastModifiedLedgerSeq: 88 },
    });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('repaired');
    expect(result.driftFields).toEqual(['ledger']);
    expect(result.repairedFields).toEqual(['lastSyncedLedger']);

    const updated = await Escrow.findById(escrow._id).lean();
    expect(updated?.amount).toBe(25);
    expect(updated?.lastSyncedLedger).toBe(88);
    expect(updated?.status).toBe(EscrowStatus.LOCKED);
  });

  it('does not move lastSyncedLedger backwards when chain metadata is stale', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.LOCKED,
      amount: 25,
      lastSyncedLedger: 90,
    });
    const service = buildService({
      [contractId]: { status: 'locked', balance: 250_000_000, lastModifiedLedgerSeq: 80 },
    });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('consistent');
    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.lastSyncedLedger).toBe(90);
    expect(await AuditLog.countDocuments()).toBe(0);
  });

  it('flags unrepresentable on-chain balances instead of corrupting the amount', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.LOCKED,
      amount: 100,
      lastSyncedLedger: 10,
    });
    const service = buildService({
      [contractId]: {
        status: 'locked',
        balance: '999999999999999999999999999999999',
        lastModifiedLedgerSeq: 10,
      },
    });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('mismatch');
    expect(result.driftFields).toEqual(['balance']);
    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.amount).toBe(100);
    expect(unchanged?.status).toBe(EscrowStatus.LOCKED);
    expect(await AuditLog.countDocuments({ action: 'escrow.reconciliation.mismatch' })).toBe(1);
  });

  // ── Healthy / non-destructive behaviour ─────────────────────────────────────

  it('skips healthy escrows without any database writes', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.LOCKED,
      amount: 25,
      lastSyncedLedger: 10,
    });
    const service = buildService({
      [contractId]: { status: 'locked', balance: 250_000_000, lastModifiedLedgerSeq: 10 },
    });
    const repairSpy = jest.spyOn(escrowRepository, 'repairReconciledFields');
    const auditSpy = jest.spyOn(auditLogRepository, 'record');

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('consistent');
    expect(result.auditLogId).toBeUndefined();
    expect(repairSpy).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
    expect(await AuditLog.countDocuments()).toBe(0);
    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.amount).toBe(25);
    expect(unchanged?.status).toBe(EscrowStatus.LOCKED);
  });

  it('treats pending with missing on-chain state as consistent and writes nothing', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.PENDING,
      amount: 100,
    });
    const service = buildService({ [contractId]: 'missing' });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('consistent');
    expect(result.onChainStatus).toBeNull();
    expect(await AuditLog.countDocuments()).toBe(0);
    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.status).toBe(EscrowStatus.PENDING);
    expect(unchanged?.amount).toBe(100);
  });

  it('flags missing on-chain state for a locked escrow as mismatch without mutation', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.LOCKED,
      amount: 100,
      lastSyncedLedger: 7,
    });
    const service = buildService({ [contractId]: 'missing' });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('mismatch');
    expect(result.driftFields).toEqual(['status']);
    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.status).toBe(EscrowStatus.LOCKED);
    expect(unchanged?.amount).toBe(100);
    expect(unchanged?.lastSyncedLedger).toBe(7);
    expect(await AuditLog.countDocuments({ action: 'escrow.reconciliation.mismatch' })).toBe(1);
  });

  it('records RPC and malformed state failures as errors without touching the escrow', async () => {
    const rpcContract = newContractId();
    const malformedContract = newContractId();
    const rpcEscrow = await seedEscrow({
      contractId: rpcContract,
      status: EscrowStatus.LOCKED,
      amount: 100,
    });
    const malformedEscrow = await seedEscrow({
      contractId: malformedContract,
      status: EscrowStatus.LOCKED,
      amount: 50,
    });
    const service = buildService({
      [rpcContract]: 'rpc-error',
      [malformedContract]: 'malformed',
    });

    const rpcResult = await service.reconcileEscrow(String(rpcEscrow._id));
    const malformedResult = await service.reconcileEscrow(String(malformedEscrow._id));

    expect(rpcResult.outcome).toBe('error');
    expect(malformedResult.outcome).toBe('error');
    expect(await AuditLog.countDocuments({ action: 'escrow.reconciliation.error' })).toBe(2);

    const rpcUnchanged = await Escrow.findById(rpcEscrow._id).lean();
    const malformedUnchanged = await Escrow.findById(malformedEscrow._id).lean();
    expect(rpcUnchanged?.status).toBe(EscrowStatus.LOCKED);
    expect(rpcUnchanged?.amount).toBe(100);
    expect(malformedUnchanged?.status).toBe(EscrowStatus.LOCKED);
    expect(malformedUnchanged?.amount).toBe(50);
  });

  // ── Terminal race handling ──────────────────────────────────────────────────

  it('skips without writes while a lifecycle lock is held (mid-release race)', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.LOCKED,
      amount: 100,
      lastSyncedLedger: 10,
    });
    mockedWithLocks.mockRejectedValueOnce(new Error('lock is held by release'));
    const service = buildService({
      [contractId]: { status: 'released', balance: 0, lastModifiedLedgerSeq: 99 },
    });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('skipped');
    expect(result.auditLogId).toBeUndefined();
    expect(mockedWithLocks).toHaveBeenCalledWith(
      expect.arrayContaining([
        `escrow:release:${String(escrow._id)}`,
        `escrow:release:${contractId}`,
        `escrow:resolve:${String(escrow._id)}`,
        `escrow:resolve:${contractId}`,
        `escrow:reconcile:${String(escrow._id)}`,
      ]),
      expect.any(Function),
    );

    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.status).toBe(EscrowStatus.LOCKED);
    expect(unchanged?.amount).toBe(100);
    expect(unchanged?.lastSyncedLedger).toBe(10);
    expect(await AuditLog.countDocuments()).toBe(0);
  });

  it('never downgrades a terminal escrow when on-chain state disagrees', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.RELEASED,
      amount: 100,
      lastSyncedLedger: 20,
    });
    const service = buildService({
      [contractId]: { status: 'locked', balance: 1_000_000_000, lastModifiedLedgerSeq: 21 },
    });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('mismatch');
    expect(result.driftFields).toEqual(['status']);
    expect(result.reason).toMatch(/terminal/i);
    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.status).toBe(EscrowStatus.RELEASED);
    expect(unchanged?.amount).toBe(100);
    expect(unchanged?.lastSyncedLedger).toBe(20);
    expect(await AuditLog.countDocuments({ action: 'escrow.reconciliation.mismatch' })).toBe(1);
  });

  it('treats a terminal escrow matching chain state as consistent without rewriting it', async () => {
    const contractId = newContractId();
    const escrow = await seedEscrow({
      contractId,
      status: EscrowStatus.REFUNDED,
      amount: 100,
      lastSyncedLedger: 20,
    });
    const service = buildService({
      [contractId]: { status: 'refunded', balance: 0, lastModifiedLedgerSeq: 99 },
    });

    const result = await service.reconcileEscrow(String(escrow._id));

    expect(result.outcome).toBe('consistent');
    expect(await AuditLog.countDocuments()).toBe(0);
    const unchanged = await Escrow.findById(escrow._id).lean();
    expect(unchanged?.amount).toBe(100);
    expect(unchanged?.lastSyncedLedger).toBe(20);
  });

  // ── Batch sweep & job ───────────────────────────────────────────────────────

  it('sweeps active contract-backed escrows only and isolates failures', async () => {
    const consistentContract = newContractId();
    const repairContract = newContractId();
    const mismatchContract = newContractId();
    const errorContract = newContractId();
    const terminalContract = newContractId();

    const consistent = await seedEscrow({
      contractId: consistentContract,
      status: EscrowStatus.LOCKED,
      amount: 25,
      lastSyncedLedger: 10,
    });
    const repairable = await seedEscrow({
      contractId: repairContract,
      status: EscrowStatus.LOCKED,
      amount: 100,
      lastSyncedLedger: 10,
    });
    const mismatched = await seedEscrow({
      contractId: mismatchContract,
      status: EscrowStatus.DISPUTED,
      amount: 100,
      lastSyncedLedger: 10,
    });
    const errored = await seedEscrow({
      contractId: errorContract,
      status: EscrowStatus.LOCKED,
      amount: 100,
      lastSyncedLedger: 10,
    });
    const terminal = await seedEscrow({
      contractId: terminalContract,
      status: EscrowStatus.RELEASED,
      amount: 100,
      lastSyncedLedger: 10,
    });
    const noContract = await seedEscrow({ status: EscrowStatus.PENDING, amount: 100 });

    const service = buildService({
      [consistentContract]: { status: 'locked', balance: 250_000_000, lastModifiedLedgerSeq: 10 },
      [repairContract]: { status: 'locked', balance: 2_000_000_000, lastModifiedLedgerSeq: 10 },
      [mismatchContract]: { status: 'refunded', balance: 0, lastModifiedLedgerSeq: 11 },
      [errorContract]: 'rpc-error',
      [terminalContract]: { status: 'released', balance: 0, lastModifiedLedgerSeq: 30 },
    });

    const batch = await service.reconcileAll();

    expect(batch.totalChecked).toBe(4);
    expect(batch.consistentCount).toBe(1);
    expect(batch.repairedCount).toBe(1);
    expect(batch.mismatchCount).toBe(1);
    expect(batch.errorCount).toBe(1);
    expect(batch.skippedCount).toBe(0);
    expect(batch.results.map((r) => r.escrowId)).toEqual(
      expect.arrayContaining([
        String(consistent._id),
        String(repairable._id),
        String(mismatched._id),
        String(errored._id),
      ]),
    );
    expect(batch.results.some((r) => r.escrowId === String(terminal._id))).toBe(false);
    expect(batch.results.some((r) => r.escrowId === String(noContract._id))).toBe(false);

    // Terminal escrow and contract-less escrow remain untouched.
    const terminalDoc = await Escrow.findById(terminal._id).lean();
    expect(terminalDoc?.status).toBe(EscrowStatus.RELEASED);
    expect(terminalDoc?.amount).toBe(100);
    const noContractDoc = await Escrow.findById(noContract._id).lean();
    expect(noContractDoc?.status).toBe(EscrowStatus.PENDING);
    expect(await AuditLog.countDocuments({ targetId: terminal._id })).toBe(0);

    // Active statuses enumerated by the service are all non-terminal.
    expect(ACTIVE_RECONCILIATION_STATUSES).not.toContain(EscrowStatus.RELEASED);
    expect(ACTIVE_RECONCILIATION_STATUSES).not.toContain(EscrowStatus.REFUNDED);
    expect(ACTIVE_RECONCILIATION_STATUSES).not.toContain(EscrowStatus.RESOLVED);
  });

  it('runs a single guarded sweep and skips overlapping ticks', async () => {
    let releaseFirst: ((batch: ReconciliationBatchResult) => void) | undefined;
    const batch: ReconciliationBatchResult = {
      scannedAt: new Date().toISOString(),
      totalChecked: 0,
      consistentCount: 0,
      repairedCount: 0,
      mismatchCount: 0,
      errorCount: 0,
      skippedCount: 0,
      results: [],
    };
    const spy = jest.spyOn(escrowReconciliationService, 'reconcileAll').mockImplementation(
      () =>
        new Promise<ReconciliationBatchResult>((resolve) => {
          releaseFirst = resolve;
        }),
    );

    const first = runEscrowReconciliationSweep();
    const second = await runEscrowReconciliationSweep();
    expect(second).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);

    releaseFirst?.(batch);
    await expect(first).resolves.toEqual(batch);
  });

  it('starts and stops the scheduled reconciliation job idempotently', () => {
    const first = startEscrowReconciliationJob();
    const second = startEscrowReconciliationJob();
    expect(second).toBe(first);
    stopEscrowReconciliationJob();
    stopEscrowReconciliationJob();
    // Restart after stop creates a fresh task.
    const restarted = startEscrowReconciliationJob();
    expect(restarted).not.toBe(first);
    stopEscrowReconciliationJob();
  });

  // ── Admin endpoints ─────────────────────────────────────────────────────────

  describe('admin reconciliation endpoints', () => {
    it('lists and filters reconciliation outcomes for admins', async () => {
      const admin = await createUser(UserRole.ADMIN);
      const token = signToken(admin._id.toString());

      const mismatchContract = newContractId();
      const repairContract = newContractId();
      const mismatchEscrow = await seedEscrow({
        contractId: mismatchContract,
        status: EscrowStatus.LOCKED,
        amount: 100,
        lastSyncedLedger: 10,
      });
      const repairEscrow = await seedEscrow({
        contractId: repairContract,
        status: EscrowStatus.LOCKED,
        amount: 100,
        lastSyncedLedger: 10,
      });
      const service = buildService({
        [mismatchContract]: { status: 'refunded', balance: 0, lastModifiedLedgerSeq: 11 },
        [repairContract]: { status: 'locked', balance: 2_000_000_000, lastModifiedLedgerSeq: 10 },
      });
      await service.reconcileEscrow(String(mismatchEscrow._id));
      await service.reconcileEscrow(String(repairEscrow._id));

      const all = await request(app)
        .get('/api/v1/admin/escrows/reconciliation')
        .set('Authorization', `Bearer ${token}`);
      expect(all.status).toBe(200);
      expect(all.body.data.total).toBe(2);
      expect(all.body.data.items).toHaveLength(2);

      const mismatches = await request(app)
        .get('/api/v1/admin/escrows/reconciliation?outcome=mismatch')
        .set('Authorization', `Bearer ${token}`);
      expect(mismatches.status).toBe(200);
      expect(mismatches.body.data.total).toBe(1);
      expect(mismatches.body.data.items[0].outcome).toBe('mismatch');
      expect(mismatches.body.data.items[0].escrowId).toBe(String(mismatchEscrow._id));

      const byEscrow = await request(app)
        .get(`/api/v1/admin/escrows/reconciliation?escrowId=${String(repairEscrow._id)}`)
        .set('Authorization', `Bearer ${token}`);
      expect(byEscrow.status).toBe(200);
      expect(byEscrow.body.data.total).toBe(1);
      expect(byEscrow.body.data.items[0].outcome).toBe('repaired');
      expect(byEscrow.body.data.items[0].repairedFields).toEqual(['amount']);

      const invalidOutcome = await request(app)
        .get('/api/v1/admin/escrows/reconciliation?outcome=bogus')
        .set('Authorization', `Bearer ${token}`);
      expect(invalidOutcome.status).toBe(400);

      const invalidEscrow = await request(app)
        .get('/api/v1/admin/escrows/reconciliation?escrowId=not-an-id')
        .set('Authorization', `Bearer ${token}`);
      expect(invalidEscrow.status).toBe(400);

      const invalidPage = await request(app)
        .get('/api/v1/admin/escrows/reconciliation?page=0')
        .set('Authorization', `Bearer ${token}`);
      expect(invalidPage.status).toBe(400);
    });

    it('enforces admin authentication and role for reconciliation endpoints', async () => {
      const regular = await createUser(UserRole.USER);
      const token = signToken(regular._id.toString());

      const unauthenticated = await request(app).get('/api/v1/admin/escrows/reconciliation');
      expect(unauthenticated.status).toBe(401);

      const forbiddenList = await request(app)
        .get('/api/v1/admin/escrows/reconciliation')
        .set('Authorization', `Bearer ${token}`);
      expect(forbiddenList.status).toBe(403);

      const forbiddenRun = await request(app)
        .post('/api/v1/admin/escrows/reconciliation/run')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(forbiddenRun.status).toBe(403);
    });

    it('triggers single-escrow reconciliation as the acting admin', async () => {
      const admin = await createUser(UserRole.ADMIN);
      const token = signToken(admin._id.toString());
      const escrowId = new Types.ObjectId().toString();
      const expected = {
        escrowId,
        deliveryId: new Types.ObjectId().toString(),
        contractId: newContractId(),
        outcome: 'mismatch' as const,
        driftFields: ['status' as const],
        repairedFields: [],
        localStatus: EscrowStatus.LOCKED,
        onChainStatus: 'refunded',
        localAmount: 100,
        onChainBalance: '0',
        localLastSyncedLedger: 10,
        onChainLedger: 11,
        reason: 'status drift',
        checkedAt: new Date().toISOString(),
      };
      const spy = jest
        .spyOn(escrowReconciliationService, 'reconcileEscrow')
        .mockResolvedValue(expected);

      const res = await request(app)
        .post('/api/v1/admin/escrows/reconciliation/run')
        .set('Authorization', `Bearer ${token}`)
        .send({ escrowId });

      expect(res.status).toBe(200);
      expect(res.body.data.result.outcome).toBe('mismatch');
      expect(spy).toHaveBeenCalledWith(escrowId, { actorId: admin._id.toString() });

      const invalid = await request(app)
        .post('/api/v1/admin/escrows/reconciliation/run')
        .set('Authorization', `Bearer ${token}`)
        .send({ escrowId: '   ' });
      expect(invalid.status).toBe(400);
    });

    it('triggers a full reconciliation sweep on demand', async () => {
      const admin = await createUser(UserRole.ADMIN);
      const token = signToken(admin._id.toString());
      const batch: ReconciliationBatchResult = {
        scannedAt: new Date().toISOString(),
        totalChecked: 3,
        consistentCount: 1,
        repairedCount: 1,
        mismatchCount: 1,
        errorCount: 0,
        skippedCount: 0,
        results: [],
      };
      const spy = jest.spyOn(escrowReconciliationService, 'reconcileAll').mockResolvedValue(batch);

      const res = await request(app)
        .post('/api/v1/admin/escrows/reconciliation/run')
        .set('Authorization', `Bearer ${token}`)
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.data.totalChecked).toBe(3);
      expect(res.body.data.mismatchCount).toBe(1);
      expect(spy).toHaveBeenCalledWith({ actorId: admin._id.toString() });
    });
  });
});
