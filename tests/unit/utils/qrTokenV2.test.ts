import {
  assertHandoffQrV2Context,
  canonicalHandoffQrV2Payload,
  generateHandoffQrV2,
  generateQrToken,
  verifyHandoffQrToken,
  verifyHandoffQrV2,
} from '../../../src/utils/qrToken';

const CONTRACT = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const DELIVERY = '507f1f77bcf86cd799439011';

const decode = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token, 'base64url').toString('utf-8'));

describe('v2 handoff QR token', () => {
  beforeAll(() => {
    process.env.QR_TOKEN_SECRET = 'qr-token-secret-for-tests';
  });

  it('encodes version, contract, network, delivery, nonce and timestamps', () => {
    const token = generateHandoffQrV2(
      { deliveryId: DELIVERY, contractAddress: CONTRACT, network: 'testnet' },
      1_700_000_000_000,
      'nonce-1',
    );
    const payload = decode(token);

    expect(payload).toMatchObject({
      version: 2,
      contractAddress: CONTRACT,
      network: 'testnet',
      deliveryId: DELIVERY,
      nonce: 'nonce-1',
      issuedAt: 1_700_000_000_000,
    });
    expect(payload.expiresAt).toBeGreaterThan(1_700_000_000_000);
    expect(typeof payload.signature).toBe('string');
    expect(verifyHandoffQrV2(token)).toMatchObject({ version: 2, contractAddress: CONTRACT });
  });

  it('uses a canonical payload independent of field order', () => {
    const payload = {
      version: 2 as const,
      contractAddress: CONTRACT,
      network: 'testnet',
      deliveryId: DELIVERY,
      nonce: 'n',
      issuedAt: 1,
      expiresAt: 2,
    };
    const reordered = {
      expiresAt: 2,
      issuedAt: 1,
      nonce: 'n',
      deliveryId: DELIVERY,
      network: 'testnet',
      contractAddress: CONTRACT,
      version: 2 as const,
    };

    expect(canonicalHandoffQrV2Payload(payload)).toBe(canonicalHandoffQrV2Payload(reordered));
  });

  it('rejects forged payloads and tampering', () => {
    const token = generateHandoffQrV2(
      { deliveryId: DELIVERY, contractAddress: CONTRACT, network: 'testnet' },
      Date.now(),
      'nonce-2',
    );
    const decoded = decode(token);
    const forged = { ...decoded, network: 'mainnet' };

    expect(() =>
      verifyHandoffQrV2(Buffer.from(JSON.stringify(forged)).toString('base64url')),
    ).toThrow('Invalid QR token signature');
    expect(() => verifyHandoffQrV2('not-a-token')).toThrow('Invalid QR token format');
  });

  it('rejects expired v2 tokens', () => {
    const token = generateHandoffQrV2(
      { deliveryId: DELIVERY, contractAddress: CONTRACT, network: 'testnet' },
      Date.now() - 86_400_000,
      'nonce-3',
    );

    expect(() => verifyHandoffQrV2(token)).toThrow('expired');
  });

  it('validates the contract and network context', () => {
    expect(() =>
      assertHandoffQrV2Context({ deliveryId: '', contractAddress: CONTRACT, network: 'testnet' }),
    ).toThrow('deliveryId is required');
    expect(() =>
      assertHandoffQrV2Context({ deliveryId: DELIVERY, contractAddress: 'GABC', network: 'testnet' }),
    ).toThrow('contractAddress must be a C... Soroban contract address');
    expect(() =>
      assertHandoffQrV2Context({ deliveryId: DELIVERY, contractAddress: CONTRACT, network: '' }),
    ).toThrow('network must be a non-empty network name');
  });

  it('keeps v1 tokens verifiable while v2 rolls out', () => {
    const legacy = generateQrToken(DELIVERY, Date.now(), 'legacy-nonce');
    const decoded = verifyHandoffQrToken(legacy);

    expect(decoded).toMatchObject({ version: 1, deliveryId: DELIVERY });

    const v2 = generateHandoffQrV2({
      deliveryId: DELIVERY,
      contractAddress: CONTRACT,
      network: 'testnet',
    });
    expect(verifyHandoffQrToken(v2)).toMatchObject({ version: 2, deliveryId: DELIVERY });
  });
});
