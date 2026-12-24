/**
 * Handoff (QR) token lifecycle: state-machine guards and one-time
 * verification. Covers every allowed transition (issued -> verified /
 * expired / revoked) and every denied one (any move out of a terminal
 * state, plus verify attempts against verified / expired / revoked
 * tokens). Uses an in-memory MongoDB, like handoffProofAudit.test.ts.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Delivery, { DeliveryStatus } from '../../../src/models/Delivery';
import HandoffToken, {
  HandoffTokenState,
  HandoffTokenTransitionError,
  assertHandoffTokenTransition,
  canTransitionHandoffToken,
} from '../../../src/models/HandoffToken';
import AuditLog from '../../../src/models/AuditLog';
import handoffTokenService from '../../../src/services/handoffTokenService';
import { generateQrToken, hashQrToken } from '../../../src/utils/qrToken';
import AppError from '../../../src/utils/AppError';

let mongo: MongoMemoryServer;
let counter = 0;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterEach(async () => {
  await Promise.all([
    Delivery.deleteMany({}),
    HandoffToken.deleteMany({}),
    AuditLog.deleteMany({}),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

async function makeDelivery(
  status: DeliveryStatus = DeliveryStatus.IN_PROGRESS,
): Promise<InstanceType<typeof Delivery>> {
  counter += 1;
  return Delivery.create({ status, trackingNumber: `HT-${counter}` });
}

/** Issue a token the way generateHandoffQrCode does: legacy fields + lifecycle record. */
async function issue(
  deliveryId: string,
  ttlMs = 60_000,
): Promise<{ token: string; expiresAt: Date }> {
  const token = generateQrToken(deliveryId);
  const expiresAt = new Date(Date.now() + ttlMs);
  await Delivery.updateOne(
    { _id: deliveryId },
    {
      $set: {
        handoffTokenHash: hashQrToken(token),
        handoffTokenExpiresAt: expiresAt,
        handoffTokenRegeneratedAt: new Date(),
      },
      $unset: { handoffTokenUsedAt: '' },
    },
  );
  await handoffTokenService.issueToken({ deliveryId, tokenHash: hashQrToken(token), expiresAt });
  return { token, expiresAt };
}

async function expectAppError(
  promise: Promise<unknown>,
  status: number,
  message: RegExp,
): Promise<void> {
  await expect(promise).rejects.toMatchObject({ statusCode: status });
  await expect(promise).rejects.toThrow(message);
}

describe('transition guard matrix', () => {
  const states = Object.values(HandoffTokenState);
  const allowed: Array<[HandoffTokenState, HandoffTokenState]> = [
    [HandoffTokenState.ISSUED, HandoffTokenState.VERIFIED],
    [HandoffTokenState.ISSUED, HandoffTokenState.EXPIRED],
    [HandoffTokenState.ISSUED, HandoffTokenState.REVOKED],
  ];

  it.each(allowed)('allows %s -> %s', (from, to) => {
    expect(canTransitionHandoffToken(from, to)).toBe(true);
    expect(() => assertHandoffTokenTransition(from, to)).not.toThrow();
  });

  it('denies every other transition, including all moves out of terminal states', () => {
    for (const from of states) {
      for (const to of states) {
        if (allowed.some(([a, b]) => a === from && b === to)) continue;
        expect(canTransitionHandoffToken(from, to)).toBe(false);
        expect(() => assertHandoffTokenTransition(from, to)).toThrow(HandoffTokenTransitionError);
      }
    }
  });

  it('transitionTo stamps the lifecycle timestamp and refuses terminal moves', async () => {
    const delivery = await makeDelivery();
    const doc = await HandoffToken.create({
      delivery: delivery._id,
      tokenHash: 'hash-transition-to',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const at = new Date();
    doc.transitionTo(HandoffTokenState.VERIFIED, at);
    expect(doc.state).toBe(HandoffTokenState.VERIFIED);
    expect(doc.verifiedAt).toEqual(at);
    for (const to of states) {
      expect(() => doc.transitionTo(to)).toThrow(HandoffTokenTransitionError);
    }
  });

  it('pre-save guard rejects resurrecting a terminal token via document save', async () => {
    const delivery = await makeDelivery();
    const doc = await HandoffToken.create({
      delivery: delivery._id,
      tokenHash: 'hash-pre-save',
      state: HandoffTokenState.REVOKED,
      revokedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    doc.state = HandoffTokenState.ISSUED;
    await expect(doc.save()).rejects.toThrow(HandoffTokenTransitionError);
    const persisted = await HandoffToken.findById(doc._id).lean();
    expect(persisted?.state).toBe(HandoffTokenState.REVOKED);
  });
});

describe('issuance', () => {
  it('stores only the hash and reports issued state without exposing it', async () => {
    const delivery = await makeDelivery();
    const { token } = await issue(String(delivery._id));

    const stored = await HandoffToken.findOne({ delivery: delivery._id })
      .select('+tokenHash')
      .lean();
    expect(stored?.state).toBe(HandoffTokenState.ISSUED);
    expect(stored?.tokenHash).toBe(hashQrToken(token));
    expect(stored?.tokenHash).not.toBe(token);
    expect(JSON.stringify(stored)).not.toContain(token);

    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.ISSUED);
    expect(status.source).toBe('handoff-token');
    expect(status).not.toHaveProperty('tokenHash');
  });

  it('re-issuing revokes the superseded token, which can then no longer verify', async () => {
    const delivery = await makeDelivery();
    const first = await issue(String(delivery._id));
    const second = await issue(String(delivery._id));

    const firstDoc = await HandoffToken.findOne({ tokenHash: hashQrToken(first.token) })
      .select('+tokenHash')
      .lean();
    expect(firstDoc?.state).toBe(HandoffTokenState.REVOKED);
    expect(firstDoc?.revokedReason).toMatch(/superseded/);

    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token: first.token }),
      409,
      /revoked/,
    );
    const result = await handoffTokenService.verifyToken({
      deliveryId: String(delivery._id),
      token: second.token,
    });
    expect(result.verified).toBe(true);
  });
});

describe('one-time verification', () => {
  it('issued -> verified, sets legacy handoffTokenUsedAt, persists attempt + audit', async () => {
    const delivery = await makeDelivery();
    const { token } = await issue(String(delivery._id));

    const result = await handoffTokenService.verifyToken({
      deliveryId: String(delivery._id),
      token,
      context: { device: 'test-device', ip: '127.0.0.1' },
    });
    expect(result.state).toBe(HandoffTokenState.VERIFIED);

    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.VERIFIED);
    expect(status.verifiedAt).not.toBeNull();
    expect(status.scanAttemptCount).toBe(1);
    expect(status.lastScanAttempt?.outcome).toBe('verified');

    const legacy = await Delivery.findById(delivery._id).select('+handoffTokenUsedAt').lean();
    expect(legacy?.handoffTokenUsedAt).toBeInstanceOf(Date);

    const audits = await AuditLog.find({ action: 'handoff.scan' }).lean();
    expect(audits).toHaveLength(1);
    expect(audits[0].meta?.tokenOutcome).toBe('verified');
    expect(audits[0].meta?.tokenHash).toBe(hashQrToken(token));
  });

  it('rejects reuse of a verified token and persists the denied attempt', async () => {
    const delivery = await makeDelivery();
    const { token } = await issue(String(delivery._id));
    await handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token });

    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
      409,
      /already been used/,
    );
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.VERIFIED);
    expect(status.scanAttemptCount).toBe(2);
    expect(status.lastScanAttempt?.outcome).toBe('reused');
    expect(await AuditLog.countDocuments({ 'meta.tokenOutcome': 'reused' })).toBe(1);
  });

  it('exactly one of two concurrent scans verifies', async () => {
    const delivery = await makeDelivery();
    const { token } = await issue(String(delivery._id));
    const results = await Promise.allSettled([
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.VERIFIED);
    expect(status.scanAttemptCount).toBe(2);
  });

  it('rejects a revoked token', async () => {
    const delivery = await makeDelivery();
    const { token } = await issue(String(delivery._id));
    const revoked = await handoffTokenService.revokeCurrentToken(
      String(delivery._id),
      'recipient changed',
    );
    expect(revoked.state).toBe(HandoffTokenState.REVOKED);
    expect(revoked.revokedReason).toBe('recipient changed');

    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
      409,
      /revoked/,
    );
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.lastScanAttempt?.outcome).toBe('revoked');
  });

  it('rejects an expired token (state already expired)', async () => {
    const delivery = await makeDelivery();
    const { token } = await issue(String(delivery._id));
    await HandoffToken.updateOne(
      { delivery: delivery._id },
      { $set: { state: HandoffTokenState.EXPIRED, expiredAt: new Date() } },
    );
    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
      410,
      /expired/,
    );
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.lastScanAttempt?.outcome).toBe('expired');
  });

  it('lazily expires an issued token whose signed payload has lapsed', async () => {
    const delivery = await makeDelivery();
    process.env.QR_TOKEN_TTL_SECONDS = '1';
    const token = generateQrToken(String(delivery._id), Date.now() - 5_000);
    delete process.env.QR_TOKEN_TTL_SECONDS;
    await handoffTokenService.issueToken({
      deliveryId: String(delivery._id),
      tokenHash: hashQrToken(token),
      expiresAt: new Date(Date.now() - 4_000),
    });
    await Delivery.updateOne(
      { _id: delivery._id },
      { $set: { handoffTokenHash: hashQrToken(token) } },
    );

    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
      410,
      /expired/,
    );
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.EXPIRED);
    expect(status.expiredAt).not.toBeNull();
    expect(status.scanAttemptCount).toBe(1);
  });

  it('rejects an invalid-signature token and persists the attempt', async () => {
    const delivery = await makeDelivery();
    const { token } = await issue(String(delivery._id));
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8'));
    decoded.signature = 'a'.repeat(decoded.signature.length);
    const tampered = Buffer.from(JSON.stringify(decoded)).toString('base64url');

    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token: tampered }),
      400,
      /Invalid QR token/,
    );
    // Tampered token has a different hash, so no token document to attach
    // to: the attempt lives in the audit log only, token stays issued.
    expect(await AuditLog.countDocuments({ 'meta.tokenOutcome': 'invalid' })).toBe(1);
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.ISSUED);
  });

  it('rejects a token belonging to another delivery', async () => {
    const delivery = await makeDelivery();
    const other = await makeDelivery();
    const { token } = await issue(String(delivery._id));
    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(other._id), token }),
      400,
      /does not belong/,
    );
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.ISSUED);
    expect(status.lastScanAttempt?.outcome).toBe('invalid');
  });

  it('rejects a well-signed but never-issued token with the legacy 409', async () => {
    const delivery = await makeDelivery();
    const token = generateQrToken(String(delivery._id));
    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
      409,
      /expired or already used/,
    );
  });

  it('does not consume the token when the delivery is not in progress', async () => {
    const delivery = await makeDelivery(DeliveryStatus.COMPLETED);
    const { token } = await issue(String(delivery._id));
    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
      409,
      /not eligible/,
    );
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.ISSUED);
  });
});

describe('revocation guards', () => {
  it.each([
    [HandoffTokenState.VERIFIED, /cannot transition from 'verified' to 'revoked'/],
    [HandoffTokenState.EXPIRED, /cannot transition from 'expired' to 'revoked'/],
    [HandoffTokenState.REVOKED, /cannot transition from 'revoked' to 'revoked'/],
  ])('cannot revoke a %s token', async (state, message) => {
    const delivery = await makeDelivery();
    await issue(String(delivery._id));
    await HandoffToken.updateOne({ delivery: delivery._id }, { $set: { state } });
    await expectAppError(
      handoffTokenService.revokeCurrentToken(String(delivery._id)),
      409,
      message as RegExp,
    );
  });

  it('404s when no token was ever issued', async () => {
    const delivery = await makeDelivery();
    await expectAppError(
      handoffTokenService.revokeCurrentToken(String(delivery._id)),
      404,
      /No handoff token/,
    );
  });
});

describe('status API backing', () => {
  it('reports state null before any issuance and 404s for unknown deliveries', async () => {
    const delivery = await makeDelivery();
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBeNull();
    expect(status.source).toBeNull();
    await expectAppError(
      handoffTokenService.getStatus(String(new mongoose.Types.ObjectId())),
      404,
      /Delivery not found/,
    );
    await expectAppError(handoffTokenService.getStatus('not-an-id'), 400, /Invalid delivery id/);
  });

  it('lazily expires an issued token past expiresAt on status read', async () => {
    const delivery = await makeDelivery();
    await issue(String(delivery._id), -1_000);
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.EXPIRED);
    expect(status.expiredAt).not.toBeNull();
    expect(status.scanAttemptCount).toBe(0);
  });

  it('derives legacy state from Delivery fields when no lifecycle record exists', async () => {
    const delivery = await makeDelivery();
    const token = generateQrToken(String(delivery._id));
    await Delivery.updateOne(
      { _id: delivery._id },
      {
        $set: {
          handoffTokenHash: hashQrToken(token),
          handoffTokenExpiresAt: new Date(Date.now() + 60_000),
          handoffTokenRegeneratedAt: new Date(),
        },
      },
    );
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.ISSUED);
    expect(status.source).toBe('delivery-legacy');
    expect(await HandoffToken.countDocuments({})).toBe(0);
  });
});

describe('legacy tokens (issued before the lifecycle model)', () => {
  it('backfills on verify, verifies once, then rejects reuse', async () => {
    const delivery = await makeDelivery();
    const token = generateQrToken(String(delivery._id));
    await Delivery.updateOne(
      { _id: delivery._id },
      {
        $set: {
          handoffTokenHash: hashQrToken(token),
          handoffTokenExpiresAt: new Date(Date.now() + 60_000),
          handoffTokenRegeneratedAt: new Date(),
        },
      },
    );
    const result = await handoffTokenService.verifyToken({
      deliveryId: String(delivery._id),
      token,
    });
    expect(result.verified).toBe(true);
    const status = await handoffTokenService.getStatus(String(delivery._id));
    expect(status.state).toBe(HandoffTokenState.VERIFIED);
    expect(status.source).toBe('handoff-token');

    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
      409,
      /already been used/,
    );
  });

  it('backfills an already-used legacy token as verified and rejects it', async () => {
    const delivery = await makeDelivery();
    const token = generateQrToken(String(delivery._id));
    await Delivery.updateOne(
      { _id: delivery._id },
      {
        $set: {
          handoffTokenHash: hashQrToken(token),
          handoffTokenExpiresAt: new Date(Date.now() + 60_000),
          handoffTokenUsedAt: new Date(),
        },
      },
    );
    await expectAppError(
      handoffTokenService.verifyToken({ deliveryId: String(delivery._id), token }),
      409,
      /already been used/,
    );
  });
});

describe('expiry sweep', () => {
  it('expires only issued tokens past their expiry', async () => {
    const a = await makeDelivery();
    const b = await makeDelivery();
    await issue(String(a._id), -1_000);
    await issue(String(b._id), 60_000);
    expect(await handoffTokenService.expireIssuedTokens()).toBe(1);
    expect((await handoffTokenService.getStatus(String(a._id))).state).toBe(
      HandoffTokenState.EXPIRED,
    );
    expect((await handoffTokenService.getStatus(String(b._id))).state).toBe(
      HandoffTokenState.ISSUED,
    );
    expect(await handoffTokenService.expireIssuedTokens()).toBe(0);
  });
});

describe('AppError shape', () => {
  it('denials are operational AppErrors with HTTP status codes', async () => {
    const delivery = await makeDelivery();
    const error = await handoffTokenService
      .revokeCurrentToken(String(delivery._id))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
  });
});
