import logger from '../../../src/config/logger';
import prometheusMetricsService from '../../../src/services/prometheusMetricsService';
import {
  generateV1QrToken,
  generateV2QrToken,
  parseOuterQrPayload,
  QR_HANDOFF_CONTRACT,
  QR_V1_TYPE,
  QrTokenValidationError,
  verifyQrToken,
} from '../../../src/services/qrTokenService';

describe('qrTokenService (v1 HMAC <-> v2 backward compatibility)', () => {
  const deliveryId = '64b64c4f3f2e4b0012345678';
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.QR_TOKEN_SECRET = 'test-qr-secret-at-least-16-chars';
    process.env.QR_TOKEN_TTL_SECONDS = '1800';
    process.env.QR_V1_ALLOWED = 'true';
    prometheusMetricsService.resetHandoffMetrics();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('verifies v2 contract-linked tokens without legacy warning', () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const v2Token = generateV2QrToken(deliveryId);

    const verified = verifyQrToken(v2Token);

    expect(verified).toMatchObject({
      deliveryId,
      version: 2,
      legacy: false,
      contract: QR_HANDOFF_CONTRACT,
    });
    expect(prometheusMetricsService.getHandoffMetricsSnapshot().qrV1LegacyUsedTotal).toBe(0);
    expect(warnSpy).not.toHaveBeenCalledWith('qr_v1_legacy_used', expect.anything());
    warnSpy.mockRestore();
  });

  it('verifies legacy v1 HMAC tokens and emits qr_v1_legacy_used log and metric', () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const v1Token = generateV1QrToken(deliveryId);

    const verified = verifyQrToken(v1Token);

    expect(verified).toMatchObject({
      deliveryId,
      version: 1,
      legacy: true,
    });
    expect(prometheusMetricsService.getHandoffMetricsSnapshot().qrV1LegacyUsedTotal).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(
      'qr_v1_legacy_used',
      expect.objectContaining({
        event: 'qr_v1_legacy_used',
        deliveryId,
        version: 1,
      }),
    );
    warnSpy.mockRestore();
  });

  it('rejects v1 tokens when QR_V1_ALLOWED=false while continuing to accept v2', () => {
    process.env.QR_V1_ALLOWED = 'false';
    const v1Token = generateV1QrToken(deliveryId);
    const v2Token = generateV2QrToken(deliveryId);

    expect(() => verifyQrToken(v1Token)).toThrow(QrTokenValidationError);
    expect(() => verifyQrToken(v1Token)).toThrow('Legacy v1 QR tokens are disabled');

    const verifiedV2 = verifyQrToken(v2Token);
    expect(verifiedV2.version).toBe(2);
    expect(verifiedV2.legacy).toBe(false);
  });

  it('rejects forged, expired, and unsupported-version tokens', () => {
    const v2Token = generateV2QrToken(deliveryId);
    const forgedV2 = `${v2Token.slice(0, -4)}AAAA`;
    expect(() => verifyQrToken(forgedV2)).toThrow('Invalid QR token signature');

    const expiredV2 = generateV2QrToken(deliveryId, Date.now() - 2_000_000);
    expect(() => verifyQrToken(expiredV2)).toThrow('QR token has expired');

    const v3Payload = Buffer.from(
      JSON.stringify({ v: 3, contract: QR_HANDOFF_CONTRACT, deliveryId }),
    ).toString('base64url');
    expect(() => verifyQrToken(`${v3Payload}.sig`)).toThrow('Unsupported QR token version: 3');
  });

  it('negotiates outer v1 and v2 QR payloads cleanly', () => {
    const v2Token = generateV2QrToken(deliveryId);
    const outerV2 = JSON.stringify({
      v: 2,
      contract: QR_HANDOFF_CONTRACT,
      deliveryId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      token: v2Token,
    });
    expect(parseOuterQrPayload(outerV2)).toMatchObject({
      version: 2,
      legacy: false,
      deliveryId,
      token: v2Token,
    });

    const v1Token = generateV1QrToken(deliveryId);
    const outerV1 = JSON.stringify({
      type: QR_V1_TYPE,
      deliveryId,
      token: v1Token,
    });
    expect(parseOuterQrPayload(outerV1)).toMatchObject({
      version: 1,
      legacy: true,
      deliveryId,
      token: v1Token,
    });
  });
});
