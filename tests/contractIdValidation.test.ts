import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk';
import {
  ContractIdValidationService,
  contractIdFormatError,
  contractInstanceLedgerKey,
} from '../src/services/contractIdValidationService';

// ─── Module mocks (for the HTTP tests) ─────────────────────────────────────────

jest.mock('../src/config/database', () => ({
  connectDatabase: jest.fn(),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../src/config/redis', () => ({
  withLock: jest
    .fn()
    .mockImplementation(async (_resourceKey: string, fn: () => Promise<any>) => fn()),
  redisClient: { get: jest.fn(), set: jest.fn() },
}));

// main currently fails to load two modules the fund endpoint does not use: a merge left
// providers/adapters.ts reading stellarConfig without importing it, and eventPoller.ts with
// syntax errors. Stand-ins keep the app importable.
jest.mock('../src/services/providers/adapters', () => ({
  defaultSorobanRpcClient: {},
  GoogleMapsRoutingProvider: class {},
}));

jest.mock('../src/services/eventPoller', () => ({
  startEventPoller: jest.fn(),
  stopEventPoller: jest.fn(),
  getEventReplayer: jest.fn(),
  EventReplayer: class {},
}));

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const VALID = StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 9));
const ACCOUNT = Keypair.random().publicKey();
const BAD_CHECKSUM = `${VALID.slice(0, -1)}${VALID.endsWith('A') ? 'B' : 'A'}`;

const fakeClient = (entries: number | Error) => ({
  getLedgerEntries: jest.fn(async (..._keys: xdr.LedgerKey[]) => {
    if (entries instanceof Error) throw entries;
    return { entries: Array.from({ length: entries }, () => ({})), latestLedger: 1 } as never;
  }),
});

// ─── Format ────────────────────────────────────────────────────────────────────

describe('contractIdFormatError', () => {
  it('accepts a Soroban contract id', () => {
    expect(contractIdFormatError(VALID)).toBeNull();
    expect(contractIdFormatError(`  ${VALID}  `)).toBeNull();
  });

  it.each([
    ['an empty value', '', /required/],
    ['a non-string', 42, /required/],
    ['an account id', ACCOUNT, /account id \("G\.\.\."\), not a Soroban contract id/],
    ['another prefix', `X${VALID.slice(1)}`, /starting with "C"/],
    ['a short id', VALID.slice(0, 40), /56 characters long \(got 40\)/],
    ['a bad checksum', BAD_CHECKSUM, /bad checksum or encoding/],
    ['a placeholder', 'CESCROWCONTRACT', /56 characters long/],
  ])('rejects %s', (_label, value, reason) => {
    expect(contractIdFormatError(value)).toMatch(reason);
  });
});

// ─── Network ───────────────────────────────────────────────────────────────────

describe('ContractIdValidationService.assertOnConfiguredNetwork', () => {
  it('accepts a contract whose instance exists on the configured network', async () => {
    const client = fakeClient(1);
    const service = new ContractIdValidationService(client, 'testnet');

    await expect(service.assertOnConfiguredNetwork(` ${VALID} `)).resolves.toBe(VALID);

    expect(client.getLedgerEntries).toHaveBeenCalledTimes(1);
    const [key] = client.getLedgerEntries.mock.calls[0];
    expect(key.toXDR('base64')).toBe(contractInstanceLedgerKey(VALID).toXDR('base64'));
    expect(key.contractData().key().switch()).toBe(xdr.ScValType.scvLedgerKeyContractInstance());
  });

  it('remembers a contract it has found, and checks each new one', async () => {
    const client = fakeClient(1);
    const service = new ContractIdValidationService(client, 'testnet');

    await service.assertOnConfiguredNetwork(VALID);
    await service.assertOnConfiguredNetwork(VALID);
    await service.assertOnConfiguredNetwork(OTHER);

    expect(client.getLedgerEntries).toHaveBeenCalledTimes(2);
  });

  it('rejects a contract that is not deployed on this network with a 400 naming it', async () => {
    const service = new ContractIdValidationService(fakeClient(0), 'mainnet');

    await expect(service.assertOnConfiguredNetwork(VALID)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/is not deployed on mainnet.*different Stellar network/),
    });
  });

  it('does not cache a miss', async () => {
    const client = fakeClient(0);
    const service = new ContractIdValidationService(client, 'mainnet');

    await expect(service.assertOnConfiguredNetwork(VALID)).rejects.toBeDefined();
    await expect(service.assertOnConfiguredNetwork(VALID)).rejects.toBeDefined();

    expect(client.getLedgerEntries).toHaveBeenCalledTimes(2);
  });

  it('answers 503, not a cross-network 400, when the RPC fails', async () => {
    const service = new ContractIdValidationService(fakeClient(new Error('ECONNRESET')), 'testnet');

    await expect(service.assertOnConfiguredNetwork(VALID)).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  it('answers 503 when the client cannot look up ledger entries', async () => {
    const service = new ContractIdValidationService({}, 'testnet');

    await expect(service.assertOnConfiguredNetwork(VALID)).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  it('rejects a malformed id with a 400 before calling the RPC', async () => {
    const client = fakeClient(1);
    const service = new ContractIdValidationService(client, 'testnet');

    await expect(service.assertOnConfiguredNetwork(ACCOUNT)).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(client.getLedgerEntries).not.toHaveBeenCalled();
  });
});

// ─── Configured contract keys ──────────────────────────────────────────────────

describe('ESCROW_CONTRACT_ID', () => {
  const saved = process.env.ESCROW_CONTRACT_ID;
  afterEach(() => {
    if (saved === undefined) delete process.env.ESCROW_CONTRACT_ID;
    else process.env.ESCROW_CONTRACT_ID = saved;
  });

  const load = (): { contractId: string } => {
    let config: { contractId: string } | undefined;
    jest.isolateModules(() => {
      // A fresh copy of the module, so it re-reads ESCROW_CONTRACT_ID.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      config = require('../src/config/escrow').escrowIndexerConfig;
    });
    return config!;
  };

  it('accepts a contract id, and empty (indexer off)', () => {
    process.env.ESCROW_CONTRACT_ID = VALID;
    expect(load().contractId).toBe(VALID);
    process.env.ESCROW_CONTRACT_ID = '';
    expect(load().contractId).toBe('');
  });

  it('refuses to start with an account id or a malformed value', () => {
    process.env.ESCROW_CONTRACT_ID = ACCOUNT;
    expect(load).toThrow(/Invalid ESCROW_CONTRACT_ID.*starts with "C"/);
    process.env.ESCROW_CONTRACT_ID = 'CESCROWCONTRACT';
    expect(load).toThrow(/Invalid ESCROW_CONTRACT_ID/);
  });
});

// ─── POST /api/v1/escrow/fund ──────────────────────────────────────────────────

describe('POST /api/v1/escrow/fund contract id checks', () => {
  /* eslint-disable @typescript-eslint/no-var-requires */
  let app: import('express').Express;
  let stellar: typeof import('../src/config/stellar');
  let mongoServer: MongoMemoryServer;
  let token: string;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    app = require('../src/app').default;
    stellar = require('../src/config/stellar');
    const User = require('../src/models/User').default;
    const { UserRole, UserStatus } = require('../src/interfaces/IUser');
    const user = await User.create({
      firstName: 'Fund',
      lastName: 'Er',
      email: `funder-${Date.now()}@example.com`,
      password: 'Password123!',
      role: UserRole.USER,
      status: UserStatus.ACTIVE,
    });
    token = jwt.sign({ userId: String(user._id) }, 'test-secret-key-16chars', { expiresIn: '1h' });
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  }, 15_000);

  afterEach(() => jest.restoreAllMocks());

  const fund = (contractId: string, key: string) =>
    request(app)
      .post('/api/v1/escrow/fund')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send({
        deliveryId: new mongoose.Types.ObjectId().toHexString(),
        contractId,
        transactionHash: 'f'.repeat(64),
        amount: 100,
        asset: 'XLM',
        ledger: 123,
      });

  it('rejects a malformed contract id with a 400 before any lookup', async () => {
    const lookup = jest.spyOn(stellar.sorobanRpcClient, 'getLedgerEntries');

    const res = await fund(ACCOUNT, 'fund-malformed');

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/not a Soroban contract id/);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects a contract that is not on the configured network with a 400', async () => {
    jest
      .spyOn(stellar.sorobanRpcClient, 'getLedgerEntries')
      .mockResolvedValue({ entries: [], latestLedger: 1 } as never);

    const res = await fund(OTHER, 'fund-cross-network');

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/is not deployed on .*different Stellar network/);
  });

  it('lets a contract on the configured network through to escrow creation', async () => {
    jest
      .spyOn(stellar.sorobanRpcClient, 'getLedgerEntries')
      .mockResolvedValue({ entries: [{}], latestLedger: 1 } as never);

    const res = await fund(VALID, 'fund-on-network');

    // Past the contract checks: the service now looks up the (non-existent) delivery.
    expect(res.status).toBe(404);
  });
});
