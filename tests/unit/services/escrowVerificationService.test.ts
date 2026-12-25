import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  EscrowVerificationService,
  SorobanEscrowBalanceReader,
  assetAmountToStroops,
  assetDisplayDecimals,
  assetStroopsToDisplay,
  amountToStroops,
  displayToStroops,
  formatAssetLabel,
  formatDisplayAmount,
  resolveEscrowAsset,
  stroopsToDisplay,
  type EscrowBalanceReader,
  type ResolvedEscrowAsset,
} from '../../../src/services/escrowVerificationService';
import { createContractDataLedgerKey } from '../../../src/services/contractStateService';
import type { ISorobanRpcClient } from '../../../src/services/providers/sorobanRpcClient';
import Escrow, { EscrowStatus, type IEscrow } from '../../../src/models/Escrow';
import AppError from '../../../src/utils/AppError';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const originalUsdcIssuer = process.env.USDC_ASSET_ISSUER;

const ISSUER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const OTHER_ISSUER = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';

beforeAll(() => {
  process.env.USDC_ASSET_ISSUER = ISSUER;
});

afterAll(() => {
  if (originalUsdcIssuer === undefined) delete process.env.USDC_ASSET_ISSUER;
  else process.env.USDC_ASSET_ISSUER = originalUsdcIssuer;
});
const ESCROW_CONTRACT_ID = 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K';
const NATIVE_SAC_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const USDC_SAC_ID = 'CDGEB6EHEYGZ2OJ37R4NIQJYA2RCBDDLDXOOVC7VXWM6YFPW7AD2DHBM';

class RecordingBalanceReader implements EscrowBalanceReader {
  public readonly calls: Array<{ escrowContractId: string; asset: ResolvedEscrowAsset }> = [];

  constructor(private readonly balance: bigint) {}

  async readBalance(input: {
    escrowContractId: string;
    asset: ResolvedEscrowAsset;
  }): Promise<bigint> {
    this.calls.push(input);
    return this.balance;
  }
}

const fakeRpcClient = (entryValue?: unknown): ISorobanRpcClient =>
  ({
    getLedgerEntries: jest.fn().mockResolvedValue(
      entryValue === undefined
        ? { entries: [], latestLedger: 100 }
        : {
            entries: [
              {
                val: {
                  contractData: () => ({ val: () => nativeToScVal(entryValue) }),
                } as unknown as xdr.LedgerEntryData,
              },
            ],
            latestLedger: 100,
          },
    ),
  }) as unknown as ISorobanRpcClient;

describe('escrowVerificationService helpers', () => {
  it('uses documented 7-decimal stroop precision for conversions', () => {
    expect(amountToStroops(25.0500001)).toBe(250_500_001n);
    expect(amountToStroops(15.99)).toBe(159_900_000n);
    expect(amountToStroops(0)).toBe(0n);
    expect(stroopsToDisplay(250_500_001n)).toBe('25.0500001');
    expect(stroopsToDisplay('159900000')).toBe('15.9900000');
    expect(stroopsToDisplay('-1')).toBe('-0.0000001');
    expect(displayToStroops('25.0500001')).toBe(250_500_001n);
    expect(displayToStroops('15.99')).toBe(159_900_000n);
    expect(assetDisplayDecimals({ type: 'native' })).toBe(7);
    expect(assetDisplayDecimals({ type: 'issued' })).toBe(7);
  });

  it('rejects invalid amounts and over-precise display strings', () => {
    expect(() => amountToStroops(-1)).toThrow(AppError);
    expect(() => amountToStroops(Number.NaN)).toThrow(AppError);
    expect(() => stroopsToDisplay('12.5')).toThrow(AppError);
    expect(() => displayToStroops('1.12345678')).toThrow(AppError);
    expect(() => displayToStroops('not-a-number')).toThrow(AppError);
    expect(() => assetDisplayDecimals({ type: 'unknown' })).toThrow(AppError);
  });

  it('applies per-asset conversion helpers for native and issued assets', () => {
    const native = resolveEscrowAsset({ code: 'xlm' });
    const issued = resolveEscrowAsset({ code: 'usdc', issuer: ISSUER });

    expect(assetAmountToStroops(native, 12.5)).toBe(125_000_000n);
    expect(assetStroopsToDisplay(native, 125_000_000n)).toBe('12.5000000');
    expect(assetAmountToStroops(issued, 15.99)).toBe(159_900_000n);
    expect(assetStroopsToDisplay(issued, 159_900_000n)).toBe('15.9900000');
    expect(formatAssetLabel(native)).toBe('XLM');
    expect(formatAssetLabel(issued)).toBe(`USDC:${ISSUER}`);
    expect(formatDisplayAmount(159_900_000n, issued)).toBe(
      '15.9900000 USDC:GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
    );
  });

  describe('resolveEscrowAsset', () => {
    it('resolves native XLM to the native SAC without an issuer', () => {
      expect(resolveEscrowAsset({ code: 'XLM' })).toEqual({
        type: 'native',
        code: 'XLM',
        supported: true,
        sacContractId: NATIVE_SAC_ID,
      });
    });

    it('resolves configured issued assets to their SAC', () => {
      expect(resolveEscrowAsset({ code: 'usdc', issuer: ISSUER })).toEqual({
        type: 'issued',
        code: 'USDC',
        issuer: ISSUER,
        supported: true,
        sacContractId: USDC_SAC_ID,
      });
    });

    it('marks issued assets without issuer metadata as unknown', () => {
      expect(resolveEscrowAsset({ code: 'USDC' })).toEqual({
        type: 'unknown',
        code: 'USDC',
        supported: false,
        reason: 'MISSING_ISSUER',
      });
    });

    it('marks unconfigured assets as unknown', () => {
      expect(resolveEscrowAsset({ code: 'FOO', issuer: OTHER_ISSUER })).toEqual({
        type: 'unknown',
        code: 'FOO',
        issuer: OTHER_ISSUER,
        supported: false,
        reason: 'UNKNOWN_ASSET',
      });
    });

    it('handles malformed codes, invalid issuers, and XLM with an issuer', () => {
      expect(resolveEscrowAsset({ code: '' }).reason).toBe('MALFORMED_ASSET');
      expect(resolveEscrowAsset({ code: 'USDC', issuer: 'not-an-issuer' })).toMatchObject({
        type: 'unknown',
        reason: 'INVALID_ISSUER',
        supported: false,
      });
      expect(resolveEscrowAsset({ code: 'XLM', issuer: ISSUER })).toMatchObject({
        type: 'unknown',
        reason: 'UNEXPECTED_ISSUER',
        supported: false,
      });
    });
  });
});

describe('SorobanEscrowBalanceReader', () => {
  it('reads the native SAC balance for native XLM', async () => {
    const client = fakeRpcClient(250_500_001n);
    const reader = new SorobanEscrowBalanceReader(client);

    await expect(
      reader.readBalance({
        escrowContractId: ESCROW_CONTRACT_ID,
        asset: resolveEscrowAsset({ code: 'XLM' }),
      }),
    ).resolves.toBe(250_500_001n);

    const expectedKey = createContractDataLedgerKey(
      NATIVE_SAC_ID,
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), new Address(ESCROW_CONTRACT_ID).toScVal()]),
    );
    // The reader must target the native SAC for the escrow contract address.
    expect(client.getLedgerEntries).toHaveBeenCalledTimes(1);
    const passedKey = (client.getLedgerEntries as jest.Mock).mock.calls[0][0] as xdr.LedgerKey;
    expect(passedKey.toXDR('base64')).toBe(expectedKey.toXDR('base64'));
  });

  it('reads the issued asset SAC balance for an issued asset', async () => {
    const client = fakeRpcClient(159_900_000n);
    const reader = new SorobanEscrowBalanceReader(client);

    await expect(
      reader.readBalance({
        escrowContractId: ESCROW_CONTRACT_ID,
        asset: resolveEscrowAsset({ code: 'USDC', issuer: ISSUER }),
      }),
    ).resolves.toBe(159_900_000n);
    expect(client.getLedgerEntries).toHaveBeenCalledTimes(1);
  });

  it('treats a missing ledger entry as a zero balance', async () => {
    const client = fakeRpcClient();
    const reader = new SorobanEscrowBalanceReader(client);

    await expect(
      reader.readBalance({
        escrowContractId: ESCROW_CONTRACT_ID,
        asset: resolveEscrowAsset({ code: 'XLM' }),
      }),
    ).resolves.toBe(0n);
  });

  it('rejects unsupported balance representations and RPC failures', async () => {
    const malformedReader = new SorobanEscrowBalanceReader(fakeRpcClient('not-a-number'));
    await expect(
      malformedReader.readBalance({
        escrowContractId: ESCROW_CONTRACT_ID,
        asset: resolveEscrowAsset({ code: 'XLM' }),
      }),
    ).rejects.toThrow(/could not be decoded|unsupported/);

    const failingClient = {
      getLedgerEntries: jest.fn().mockRejectedValue(new Error('offline')),
    } as unknown as ISorobanRpcClient;
    const failingReader = new SorobanEscrowBalanceReader(failingClient);
    await expect(
      failingReader.readBalance({
        escrowContractId: ESCROW_CONTRACT_ID,
        asset: resolveEscrowAsset({ code: 'XLM' }),
      }),
    ).rejects.toMatchObject({ statusCode: 502 });
  });

  it('rejects invalid escrow contract ids and unknown assets before RPC', async () => {
    const client = fakeRpcClient(1n);
    const reader = new SorobanEscrowBalanceReader(client);

    await expect(
      reader.readBalance({
        escrowContractId: 'not-a-contract',
        asset: resolveEscrowAsset({ code: 'XLM' }),
      }),
    ).rejects.toMatchObject({ statusCode: 422 });

    await expect(
      reader.readBalance({
        escrowContractId: ESCROW_CONTRACT_ID,
        asset: resolveEscrowAsset({ code: 'UNKNOWN' }),
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(client.getLedgerEntries).not.toHaveBeenCalled();
  });
});

describe('EscrowVerificationService', () => {
  let mongod: MongoMemoryServer;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  }, 30_000);

  beforeEach(async () => {
    await Escrow.deleteMany({});
  });

  const createEscrow = async (
    overrides: Partial<{
      contractId: string;
      amount: number;
      assetCode?: string;
      asset?: string;
      assetIssuer?: string;
    }> = {},
  ): Promise<IEscrow> =>
    Escrow.create({
      delivery: new Types.ObjectId(),
      contractId: overrides.contractId ?? ESCROW_CONTRACT_ID,
      amount: overrides.amount ?? 25.0500001,
      assetCode: 'assetCode' in overrides ? overrides.assetCode : 'XLM',
      ...('asset' in overrides ? { asset: overrides.asset } : {}),
      ...(overrides.assetIssuer ? { assetIssuer: overrides.assetIssuer } : {}),
      status: EscrowStatus.LOCKED,
    });

  it('verifies a native XLM escrow with stroop-accurate display values', async () => {
    const escrow = await createEscrow({ amount: 25.0500001 });
    const reader = new RecordingBalanceReader(250_500_001n);
    const service = new EscrowVerificationService({ balanceReader: reader });

    const result = await service.verifyByContractId(ESCROW_CONTRACT_ID);

    expect(result.verified).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.asset).toMatchObject({
      type: 'native',
      code: 'XLM',
      supported: true,
      sacContractId: NATIVE_SAC_ID,
    });
    expect(result.stored).toEqual({
      amount: 25.0500001,
      stroops: '250500001',
      display: '25.0500001',
    });
    expect(result.onChain).toEqual({
      stroops: '250500001',
      display: '25.0500001',
    });
    expect(result.difference).toEqual({ stroops: '0', display: '0.0000000' });
    expect(result.display).toBe('25.0500001 XLM');
    expect(result.escrowId).toBe(String(escrow._id));
    expect(reader.calls).toHaveLength(1);
    expect(reader.calls[0].escrowContractId).toBe(ESCROW_CONTRACT_ID);
  });

  it('verifies an issued asset escrow against the issued asset SAC', async () => {
    const escrow = await createEscrow({
      amount: 15.99,
      assetCode: 'USDC',
      assetIssuer: ISSUER,
    });
    const reader = new RecordingBalanceReader(159_900_000n);
    const service = new EscrowVerificationService({ balanceReader: reader });

    const result = await service.verifyByContractId(ESCROW_CONTRACT_ID);

    expect(result.verified).toBe(true);
    expect(result.asset).toMatchObject({
      type: 'issued',
      code: 'USDC',
      issuer: ISSUER,
      supported: true,
      sacContractId: USDC_SAC_ID,
    });
    expect(result.stored.display).toBe('15.9900000');
    expect(result.onChain?.display).toBe('15.9900000');
    expect(result.display).toBe(
      '15.9900000 USDC:GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
    );
    expect(result.escrowId).toBe(String(escrow._id));
    expect(reader.calls[0].asset.sacContractId).toBe(USDC_SAC_ID);
  });

  it('reports a balance mismatch with the signed stroop difference', async () => {
    await createEscrow({ amount: 10 });
    const reader = new RecordingBalanceReader(99_999_999n);
    const service = new EscrowVerificationService({ balanceReader: reader });

    const result = await service.verifyByContractId(ESCROW_CONTRACT_ID);

    expect(result.verified).toBe(false);
    expect(result.reason).toBe('BALANCE_MISMATCH');
    expect(result.difference).toEqual({ stroops: '1', display: '0.0000001' });
  });

  it('returns an unverified result for an unknown asset without reading the chain', async () => {
    await createEscrow({ amount: 10, assetCode: 'FOO', assetIssuer: OTHER_ISSUER });
    const reader = new RecordingBalanceReader(0n);
    const service = new EscrowVerificationService({ balanceReader: reader });

    const result = await service.verifyByContractId(ESCROW_CONTRACT_ID);

    expect(result.verified).toBe(false);
    expect(result.reason).toBe('UNKNOWN_ASSET');
    expect(result.asset).toMatchObject({
      type: 'unknown',
      code: 'FOO',
      issuer: OTHER_ISSUER,
      supported: false,
    });
    expect(result.onChain).toBeNull();
    expect(result.difference).toBeNull();
    expect(result.display).toBe(`10.0000000 FOO:${OTHER_ISSUER}`);
    expect(reader.calls).toHaveLength(0);
  });

  it('returns an unverified result when issued asset issuer metadata is missing', async () => {
    await createEscrow({ amount: 15.99, assetCode: 'USDC' });
    const reader = new RecordingBalanceReader(0n);
    const service = new EscrowVerificationService({ balanceReader: reader });

    const result = await service.verifyByContractId(ESCROW_CONTRACT_ID);

    expect(result.verified).toBe(false);
    expect(result.reason).toBe('MISSING_ISSUER');
    expect(result.onChain).toBeNull();
    expect(result.display).toBe('15.9900000 USDC');
    expect(reader.calls).toHaveLength(0);
  });

  it('supports legacy escrow documents that store the code in `asset`', async () => {
    await Escrow.create({
      delivery: new Types.ObjectId(),
      contractId: ESCROW_CONTRACT_ID,
      amount: 5,
      asset: 'XLM',
      status: EscrowStatus.LOCKED,
    });
    const reader = new RecordingBalanceReader(50_000_000n);
    const service = new EscrowVerificationService({ balanceReader: reader });

    const result = await service.verifyByContractId(ESCROW_CONTRACT_ID);

    expect(result.verified).toBe(true);
    expect(result.asset.code).toBe('XLM');
    expect(result.display).toBe('5.0000000 XLM');
  });

  it('throws a 404 when no escrow exists for the contract', async () => {
    const service = new EscrowVerificationService({
      balanceReader: new RecordingBalanceReader(0n),
    });

    await expect(service.verifyByContractId(ESCROW_CONTRACT_ID)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('throws a 400 for an empty contract id', async () => {
    const service = new EscrowVerificationService({
      balanceReader: new RecordingBalanceReader(0n),
    });

    await expect(service.verifyByContractId('   ')).rejects.toMatchObject({ statusCode: 400 });
  });
});
