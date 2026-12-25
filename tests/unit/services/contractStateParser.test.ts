import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  ContractStateParseError,
  KNOWN_ESCROW_STATUSES,
  decodeEscrowContractState,
  parseEscrowContractState,
} from '../../../src/services/contractStateParser';

const BUYER = Keypair.fromPublicKey(
  'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
).publicKey();
const SELLER = Keypair.fromPublicKey(
  'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ',
).publicKey();
const CONTRACT = 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K';
const MAX_I128 = '170141183460469231731687303715884105727';

const addressVal = (value: string): xdr.ScVal => new Address(value).toScVal();

interface RawEscrowFixture {
  status: unknown;
  balance?: unknown;
  amount?: unknown;
  parties?: unknown;
  deadline?: unknown;
  expiresAt?: unknown;
  expires_at?: unknown;
  lockExpiresAt?: unknown;
  buyer?: unknown;
  seller?: unknown;
  payer?: unknown;
  payee?: unknown;
}

const rawFixture = (overrides: Partial<RawEscrowFixture> = {}): Record<string, unknown> => ({
  status: 'funded',
  balance: 1_000_000n,
  parties: {
    buyer: addressVal(BUYER),
    seller: addressVal(SELLER),
  },
  deadline: 1_700_000_000n,
  ...overrides,
});

const scValFixture = (overrides: Partial<RawEscrowFixture> = {}): xdr.ScVal => {
  const clean = Object.fromEntries(
    Object.entries(rawFixture(overrides)).filter(([, value]) => value !== undefined),
  );
  return nativeToScVal(clean);
};

describe('contractStateParser', () => {
  describe('decodes every known escrow contract status', () => {
    it.each(KNOWN_ESCROW_STATUSES)('decodes the %s state shape', (status) => {
      const deadline = 1_700_000_000n + BigInt(status.length);
      const state = parseEscrowContractState(scValFixture({ status, deadline }));

      expect(state).toEqual({
        status,
        balance: '1000000',
        parties: {
          buyer: BUYER,
          seller: SELLER,
        },
        deadline: Number(deadline),
      });
    });

    it('decodes released and refunded terminal states with zero remaining balance', () => {
      for (const status of ['released', 'refunded'] as const) {
        const state = parseEscrowContractState(
          scValFixture({ status, balance: 0n, deadline: undefined }),
        );

        expect(state).toEqual({
          status,
          balance: '0',
          parties: { buyer: BUYER, seller: SELLER },
        });
        expect(state).not.toHaveProperty('deadline');
      }
    });

    it('maps the legacy locked status to funded', () => {
      expect(parseEscrowContractState(scValFixture({ status: 'locked' })).status).toBe('funded');
    });

    it('normalises status casing and surrounding whitespace', () => {
      expect(parseEscrowContractState(scValFixture({ status: '  RELEASED  ' })).status).toBe(
        'released',
      );
      expect(parseEscrowContractState(scValFixture({ status: 'Disputed' })).status).toBe(
        'disputed',
      );
    });
  });

  describe('edge encodings', () => {
    it('preserves the maximum i128 balance without losing precision', () => {
      const state = parseEscrowContractState(scValFixture({ balance: BigInt(MAX_I128) }));

      expect(state.balance).toBe(MAX_I128);
    });

    it('accepts zero, numeric strings, and leading-zero balances', () => {
      expect(parseEscrowContractState(rawFixture({ balance: 0 })).balance).toBe('0');
      expect(parseEscrowContractState(rawFixture({ balance: '0' })).balance).toBe('0');
      expect(parseEscrowContractState(rawFixture({ balance: '000123' })).balance).toBe('123');
      expect(parseEscrowContractState(rawFixture({ balance: 42 })).balance).toBe('42');
    });

    it('keeps deadlines above the safe integer range as decimal strings', () => {
      const state = parseEscrowContractState(
        rawFixture({ deadline: undefined, expiresAt: BigInt(MAX_I128) }),
      );

      expect(state.deadline).toBe(MAX_I128);
    });

    it('omits absent optional fields instead of inventing values', () => {
      const state = parseEscrowContractState(
        rawFixture({
          deadline: undefined,
          parties: { buyer: addressVal(BUYER) },
        }),
      );

      expect(state).toEqual({
        status: 'funded',
        balance: '1000000',
        parties: { buyer: BUYER },
      });
      expect(state).not.toHaveProperty('deadline');
      expect(state.parties).not.toHaveProperty('seller');
    });

    it('omits null optional deadlines', () => {
      const state = parseEscrowContractState(rawFixture({ deadline: null }));

      expect(state).not.toHaveProperty('deadline');
    });

    it('decodes alias field names from older contract layouts', () => {
      const state = parseEscrowContractState({
        status: 'expired',
        amount: '2500',
        payer: BUYER,
        payee: CONTRACT,
        expires_at: '1700000010',
      });

      expect(state).toEqual({
        status: 'expired',
        balance: '2500',
        parties: { buyer: BUYER, seller: CONTRACT },
        deadline: 1_700_000_010,
      });
    });

    it('decodes alternate party and deadline aliases', () => {
      const withPartyAliases = parseEscrowContractState({
        status: 'disputed',
        balance: 10n,
        buyer: BUYER,
        seller: SELLER,
        lockExpiresAt: 1_700_000_020n,
      });
      expect(withPartyAliases.parties).toEqual({ buyer: BUYER, seller: SELLER });
      expect(withPartyAliases.deadline).toBe(1_700_000_020);

      const withPayerAliases = parseEscrowContractState({
        status: 'funded',
        balance: 10,
        parties: { payer: BUYER, payee: SELLER },
        expiresAt: 1n,
      });
      expect(withPayerAliases.parties).toEqual({ buyer: BUYER, seller: SELLER });
      expect(withPayerAliases.deadline).toBe(1);
    });

    it('accepts Soroban Map and Address values directly', () => {
      const state = parseEscrowContractState(
        new Map<string, unknown>([
          ['status', 'funded'],
          ['balance', 9_007_199_254_740_993n],
          ['parties', new Map<string, unknown>([['buyer', new Address(BUYER)]])],
          ['deadline', 123n],
        ]),
      );

      expect(state).toEqual({
        status: 'funded',
        balance: '9007199254740993',
        parties: { buyer: BUYER },
        deadline: 123,
      });
    });

    it('normalises plain native objects with Address instances', () => {
      const state = parseEscrowContractState({
        status: 'released',
        balance: 7n,
        parties: { buyer: new Address(BUYER), seller: new Address(CONTRACT) },
        deadline: 5n,
      });

      expect(state).toEqual({
        status: 'released',
        balance: '7',
        parties: { buyer: BUYER, seller: CONTRACT },
        deadline: 5,
      });
    });

    it('normalises arrays in extra nested fields without affecting the result', () => {
      const state = parseEscrowContractState({
        status: 'funded',
        balance: '1',
        parties: { buyer: BUYER },
        metadata: [1n, new Address(SELLER)],
      });

      expect(state).toEqual({
        status: 'funded',
        balance: '1',
        parties: { buyer: BUYER },
      });
    });
  });

  describe('unknown future variants', () => {
    it('decodes an unknown status with an explicit unknown marker and raw value', () => {
      const state = parseEscrowContractState(
        scValFixture({ status: 'cancelled_v2', balance: 500n, deadline: 99n }),
      );

      expect(state).toEqual({
        status: 'unknown',
        rawStatus: 'cancelled_v2',
        balance: '500',
        parties: { buyer: BUYER, seller: SELLER },
        deadline: 99,
      });
    });

    it('preserves the original casing of unknown future variants', () => {
      const state = parseEscrowContractState(scValFixture({ status: 'PartialRelease' }));

      expect(state.status).toBe('unknown');
      expect(state.rawStatus).toBe('PartialRelease');
    });

    it('decodes the literal unknown status as an explicit unknown marker', () => {
      const state = parseEscrowContractState(rawFixture({ status: 'unknown' }));

      expect(state.status).toBe('unknown');
      expect(state.rawStatus).toBe('unknown');
    });
  });

  describe('malformed state raises typed errors', () => {
    const expectParseError = (
      input: unknown,
      code: ContractStateParseError['code'],
      messagePart?: string,
    ): void => {
      try {
        parseEscrowContractState(input);
        throw new Error('Expected parseEscrowContractState to throw.');
      } catch (error) {
        expect(error).toBeInstanceOf(ContractStateParseError);
        const parseError = error as ContractStateParseError;
        expect(parseError.name).toBe('ContractStateParseError');
        expect(parseError.code).toBe(code);
        if (messagePart) expect(parseError.message).toContain(messagePart);
      }
    };

    it('rejects non-object roots instead of fabricating a status', () => {
      expectParseError(null, 'INVALID_STATE', 'must be an object');
      expectParseError('funded', 'INVALID_STATE');
      expectParseError([], 'INVALID_STATE');
      expectParseError(undefined, 'INVALID_STATE');
    });

    it('rejects missing or invalid statuses', () => {
      expectParseError(rawFixture({ status: undefined }), 'INVALID_STATUS', 'status');
      expectParseError(rawFixture({ status: '' }), 'INVALID_STATUS');
      expectParseError(rawFixture({ status: '   ' }), 'INVALID_STATUS');
      expectParseError(rawFixture({ status: 1 }), 'INVALID_STATUS');
      expectParseError(rawFixture({ status: { variant: 'funded' } }), 'INVALID_STATUS');
    });

    it('rejects missing or invalid balances', () => {
      expectParseError(rawFixture({ balance: undefined }), 'INVALID_BALANCE', 'required');
      expectParseError(rawFixture({ balance: null }), 'INVALID_BALANCE');
      expectParseError(rawFixture({ balance: -1n }), 'INVALID_BALANCE', 'non-negative');
      expectParseError(rawFixture({ balance: -1 }), 'INVALID_BALANCE');
      expectParseError(rawFixture({ balance: 1.5 }), 'INVALID_BALANCE');
      expectParseError(rawFixture({ balance: Number.MAX_SAFE_INTEGER + 1 }), 'INVALID_BALANCE');
      expectParseError(rawFixture({ balance: '12abc' }), 'INVALID_BALANCE');
      expectParseError(rawFixture({ balance: '  -5  ' }), 'INVALID_BALANCE');
      expectParseError(rawFixture({ balance: true }), 'INVALID_BALANCE');
      expectParseError(
        rawFixture({ balance: BigInt(MAX_I128) + 1n }),
        'INVALID_BALANCE',
        'maximum',
      );
    });

    it('rejects missing or malformed parties', () => {
      expectParseError(rawFixture({ parties: undefined }), 'INVALID_PARTIES', 'parties');
      expectParseError(rawFixture({ parties: 'buyer' }), 'INVALID_PARTIES');
      expectParseError(rawFixture({ parties: {} }), 'INVALID_PARTIES', 'buyer or seller');
      expectParseError(
        rawFixture({ parties: { buyer: 'not-an-address' } }),
        'INVALID_PARTIES',
        'valid Stellar',
      );
      expectParseError(rawFixture({ parties: { buyer: 42 } }), 'INVALID_PARTIES', 'string');
      expectParseError(
        rawFixture({ parties: { buyer: BUYER, seller: 'GINVALID' } }),
        'INVALID_PARTIES',
        'seller',
      );
    });

    it('rejects malformed deadlines', () => {
      expectParseError(rawFixture({ deadline: -1n }), 'INVALID_DEADLINE', 'non-negative');
      expectParseError(rawFixture({ deadline: 1.5 }), 'INVALID_DEADLINE');
      expectParseError(rawFixture({ deadline: 'tomorrow' }), 'INVALID_DEADLINE');
      expectParseError(rawFixture({ deadline: {} }), 'INVALID_DEADLINE');
      expectParseError(
        rawFixture({ deadline: BigInt(MAX_I128) + 1n }),
        'INVALID_DEADLINE',
        'maximum',
      );
      expectParseError(rawFixture({ deadline: Number.MAX_SAFE_INTEGER + 1 }), 'INVALID_DEADLINE');
    });

    it('rejects undecodable Soroban ScVal encodings', () => {
      const undecodable = {
        __proto__: xdr.ScVal.prototype,
        switch: () => {
          throw new Error('corrupt XDR');
        },
      } as unknown as xdr.ScVal;

      expectParseError(undecodable, 'INVALID_ENCODING', 'decodable');
    });

    it('exposes decodeEscrowContractState as an alias', () => {
      const state = decodeEscrowContractState(scValFixture());
      expect(state.status).toBe('funded');
      expect(state.parties).toEqual({ buyer: BUYER, seller: SELLER });
    });
  });
});
