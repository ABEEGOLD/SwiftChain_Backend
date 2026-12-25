import {
  verifyHandoffScan,
  type DeliveryStateReader,
} from '../../../src/services/handoffVerificationService';
import {
  generateHandoffQrV2,
  generateQrToken,
  hashQrToken,
} from '../../../src/utils/qrToken';

const CONTRACT = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const DELIVERY = '507f1f77bcf86cd799439011';

const readerReturning = (state: { status: string } | null): DeliveryStateReader => ({
  read: jest.fn().mockResolvedValue(state),
});

const v2Token = (deliveryId = DELIVERY): string =>
  generateHandoffQrV2({ deliveryId, contractAddress: CONTRACT, network: 'testnet' });

describe('verifyHandoffScan', () => {
  beforeAll(() => {
    process.env.QR_TOKEN_SECRET = 'qr-token-secret-for-tests';
  });

  it('verifies a v2 token whose contract state is open', async () => {
    const reader = readerReturning({ status: 'in_progress' });

    await expect(verifyHandoffScan({ token: v2Token(), deliveryId: DELIVERY, reader })).resolves.toEqual(
      {
        outcome: 'verified',
        deliveryId: DELIVERY,
        contractAddress: CONTRACT,
        network: 'testnet',
        tokenVersion: 2,
        contractChecked: true,
      },
    );
    expect(reader.read).toHaveBeenCalledWith(DELIVERY, CONTRACT, 'testnet');
  });

  it('blocks the transition when the contract state contradicts the token', async () => {
    const closed = await verifyHandoffScan({
      token: v2Token(),
      deliveryId: DELIVERY,
      reader: readerReturning({ status: 'COMPLETED' }),
    });
    const missing = await verifyHandoffScan({
      token: v2Token(),
      deliveryId: DELIVERY,
      reader: readerReturning(null),
    });
    const unavailable = await verifyHandoffScan({
      token: v2Token(),
      deliveryId: DELIVERY,
      reader: { read: jest.fn().mockRejectedValue(new Error('rpc down')) },
    });

    expect(closed).toMatchObject({ outcome: 'mismatch', reason: 'delivery_already_closed' });
    expect(missing).toMatchObject({ outcome: 'mismatch', reason: 'delivery_not_found_on_chain' });
    expect(unavailable).toMatchObject({ outcome: 'mismatch', reason: 'contract_state_unavailable' });
  });

  it('rejects invalid, expired and misplaced tokens without reading contract state', async () => {
    const reader = readerReturning({ status: 'in_progress' });
    const expired = generateHandoffQrV2(
      { deliveryId: DELIVERY, contractAddress: CONTRACT, network: 'testnet' },
      Date.now() - 86_400_000,
      'expired-nonce',
    );

    await expect(
      verifyHandoffScan({ token: 'garbage', deliveryId: DELIVERY, reader }),
    ).resolves.toMatchObject({ outcome: 'invalid', reason: 'token_invalid' });
    await expect(verifyHandoffScan({ token: expired, deliveryId: DELIVERY, reader })).resolves.toMatchObject(
      { outcome: 'invalid', reason: 'token_expired' },
    );
    await expect(
      verifyHandoffScan({ token: v2Token('507f1f77bcf86cd799439012'), deliveryId: DELIVERY, reader }),
    ).resolves.toMatchObject({ outcome: 'invalid', reason: 'token_delivery_mismatch' });
    expect(reader.read).not.toHaveBeenCalled();
  });

  it('accepts a v1 token but reports that no contract state was checked', async () => {
    const reader = readerReturning({ status: 'in_progress' });
    const legacy = generateQrToken(DELIVERY, Date.now(), 'legacy-nonce');

    await expect(verifyHandoffScan({ token: legacy, deliveryId: DELIVERY, reader })).resolves.toEqual({
      outcome: 'verified',
      reason: 'legacy_token_without_contract_context',
      deliveryId: DELIVERY,
      tokenVersion: 1,
      contractChecked: false,
    });
    expect(reader.read).not.toHaveBeenCalled();
  });

  it('hashes the same token deterministically for audit records', () => {
    const token = v2Token();

    expect(hashQrToken(token)).toBe(hashQrToken(token));
    expect(hashQrToken(token)).toHaveLength(64);
  });
});
