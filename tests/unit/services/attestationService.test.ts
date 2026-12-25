/**
 * Tests for signed escrow status attestations (#348).
 *
 * Canonicalization and verification helpers are pure; repository lookup and
 * payload construction run against a real in-memory MongoDB instance and the
 * real Escrow model so the attestation covers actual persisted data.
 */

import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Keypair } from '@stellar/stellar-sdk';
import { StatusCodes } from 'http-status-codes';
import env from '../../../src/config/env';
import Escrow, { EscrowLockStatus, EscrowStatus } from '../../../src/models/Escrow';
import {
  AttestationService,
  ATTESTATION_ALGORITHM,
  ATTESTATION_SCHEMA_VERSION,
  ATTESTATION_TYPE,
  buildEscrowStatusAttestationPayload,
  canonicalSerializeAttestationPayload,
  computeAttestationDigest,
  computePublicKeyFingerprint,
  verifyAttestation,
} from '../../../src/services/attestationService';
import { AppError } from '../../../src/utils/AppError';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const SIGNING_SEED = Buffer.alloc(32, 7);
const SIGNING_KEYPAIR = Keypair.fromRawEd25519Seed(SIGNING_SEED);
const OTHER_KEYPAIR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
const SIGNING_SECRET = SIGNING_KEYPAIR.secret();
const FIXED_NOW = new Date('2026-12-18T10:00:00.000Z');

describe('attestation canonical format', () => {
  it('serializes object keys deterministically regardless of insertion order', () => {
    const first = { z: 1, a: { y: 'two', b: [3, { d: true, c: null }] } };
    const second = { a: { b: [3, { c: null, d: true }], y: 'two' }, z: 1 };

    expect(canonicalSerializeAttestationPayload(first)).toBe(
      '{"a":{"b":[3,{"c":null,"d":true}],"y":"two"},"z":1}',
    );
    expect(computeAttestationDigest(first)).toBe(computeAttestationDigest(second));
  });

  it('computes the documented SHA-256 digest over canonical UTF-8 JSON', () => {
    const payload = { status: 'locked', amount: 10, issuedAt: FIXED_NOW };
    const canonical = '{"amount":10,"issuedAt":"2026-12-18T10:00:00.000Z","status":"locked"}';

    expect(canonicalSerializeAttestationPayload(payload)).toBe(canonical);
    expect(computeAttestationDigest(payload)).toBe(
      crypto.createHash('sha256').update(canonical, 'utf8').digest('hex'),
    );
  });
});

describe('AttestationService signing and public verification', () => {
  const service = new AttestationService({
    signingKey: SIGNING_KEYPAIR,
    now: () => FIXED_NOW,
  });

  const payload = {
    schemaVersion: ATTESTATION_SCHEMA_VERSION,
    attestationType: ATTESTATION_TYPE,
    status: EscrowStatus.LOCKED,
    amount: 42,
    issuedAt: FIXED_NOW.toISOString(),
  };

  it('produces a valid signature and digest that verify', () => {
    const signed = service.signPayload(payload);

    expect(signed.algorithm).toBe(ATTESTATION_ALGORITHM);
    expect(signed.digest).toBe(computeAttestationDigest(payload));
    expect(signed.publicKeyFingerprint).toBe(computePublicKeyFingerprint(SIGNING_KEYPAIR));

    const result = verifyAttestation(signed, { publicKey: SIGNING_KEYPAIR.publicKey() });
    expect(result).toMatchObject({
      valid: true,
      digestMatches: true,
      signatureValid: true,
      fingerprintTrusted: true,
      computedDigest: signed.digest,
    });
  });

  it('rejects a tampered payload because the digest no longer matches', () => {
    const signed = service.signPayload(payload);
    const tampered = {
      ...signed,
      payload: { ...signed.payload, amount: 1_000_000 },
    };

    const result = verifyAttestation(tampered, { publicKey: SIGNING_KEYPAIR.publicKey() });
    expect(result.valid).toBe(false);
    expect(result.digestMatches).toBe(false);
    expect(result.reason).toBe('digest_mismatch');
  });

  it('rejects a tampered payload even when the attacker recomputes the digest', () => {
    const signed = service.signPayload(payload);
    const tamperedPayload = { ...signed.payload, amount: 1_000_000 };
    const tampered = {
      ...signed,
      payload: tamperedPayload,
      digest: computeAttestationDigest(tamperedPayload),
    };

    const result = verifyAttestation(tampered, { publicKey: SIGNING_KEYPAIR.publicKey() });
    expect(result.valid).toBe(false);
    expect(result.digestMatches).toBe(true);
    expect(result.signatureValid).toBe(false);
    expect(result.reason).toBe('invalid_signature');
  });

  it('rejects an attestation signed by an unknown key fingerprint', () => {
    const signedByUnknown = new AttestationService({
      signingKey: OTHER_KEYPAIR,
      now: () => FIXED_NOW,
    }).signPayload(payload);

    const result = verifyAttestation(signedByUnknown, {
      publicKey: SIGNING_KEYPAIR.publicKey(),
    });
    expect(result.valid).toBe(false);
    expect(result.fingerprintTrusted).toBe(false);
    expect(result.reason).toBe('unknown_key_fingerprint');

    const allowListResult = verifyAttestation(signedByUnknown, {
      publicKey: OTHER_KEYPAIR.publicKey(),
      trustedFingerprints: [computePublicKeyFingerprint(SIGNING_KEYPAIR)],
    });
    expect(allowListResult.valid).toBe(false);
    expect(allowListResult.reason).toBe('unknown_key_fingerprint');
  });

  it('rejects a corrupted signature', () => {
    const signed = service.signPayload(payload);
    const bytes = Buffer.from(signed.signature, 'base64');
    bytes[0] ^= 0xff;
    const tampered = { ...signed, signature: bytes.toString('base64') };

    const result = verifyAttestation(tampered, { publicKey: SIGNING_KEYPAIR.publicKey() });
    expect(result.valid).toBe(false);
    expect(result.digestMatches).toBe(true);
    expect(result.signatureValid).toBe(false);
    expect(result.reason).toBe('invalid_signature');
  });

  it('rejects malformed input without throwing', () => {
    expect(verifyAttestation(null)).toMatchObject({
      valid: false,
      reason: 'malformed_attestation',
    });
    expect(verifyAttestation({ payload: {}, digest: 'not-a-digest' })).toMatchObject({
      valid: false,
      reason: 'malformed_attestation',
    });
  });
});

describe('AttestationService with persisted escrow data', () => {
  let mongoServer: MongoMemoryServer;
  const originalKey = env.ESCROW_ATTESTATION_SECRET_KEY;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    env.ESCROW_ATTESTATION_SECRET_KEY = SIGNING_SECRET;
  });

  afterAll(async () => {
    env.ESCROW_ATTESTATION_SECRET_KEY = originalKey;
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  afterEach(async () => {
    await Escrow.deleteMany({});
  });

  const createPersistedEscrow = async () => {
    const deliveryId = new Types.ObjectId();
    const lockedAt = new Date('2026-12-18T09:00:00.000Z');
    const expiresAt = new Date('2026-12-19T09:00:00.000Z');
    const contractId = `C${'A'.repeat(55)}`;
    const escrow = await Escrow.create({
      delivery: deliveryId,
      contractId,
      status: EscrowStatus.LOCKED,
      lockStatus: EscrowLockStatus.LOCKED,
      amount: 250.5,
      assetCode: 'USDC',
      asset: 'USDC',
      assetIssuer: SIGNING_KEYPAIR.publicKey(),
      lastSyncedLedger: 123_456,
      lockedAt,
      expiresAt,
      transactions: [
        {
          hash: 'fund-tx-hash-001',
          type: 'fund',
          ledger: 123_456,
          recordedAt: lockedAt,
        },
      ],
    });
    return { escrow, deliveryId, contractId };
  };

  it('builds a canonical payload from the persisted escrow and signs it', async () => {
    const { escrow, deliveryId, contractId } = await createPersistedEscrow();
    const service = new AttestationService({ now: () => FIXED_NOW });

    const attestation = await service.getEscrowStatusAttestation(String(escrow._id));

    expect(attestation.payload).toEqual(buildEscrowStatusAttestationPayload(escrow, FIXED_NOW));
    expect(attestation.payload).toMatchObject({
      schemaVersion: '1.0',
      attestationType: 'escrow_status',
      escrowId: String(escrow._id),
      deliveryId: String(deliveryId),
      contractId,
      status: EscrowStatus.LOCKED,
      balance: {
        amount: 250.5,
        assetCode: 'USDC',
        assetIssuer: SIGNING_KEYPAIR.publicKey(),
      },
      ledger: { lastSyncedLedger: 123_456 },
      issuedAt: FIXED_NOW.toISOString(),
    });
    expect(attestation.payload.transactions).toEqual([
      {
        hash: 'fund-tx-hash-001',
        type: 'fund',
        ledger: 123_456,
        recordedAt: '2026-12-18T09:00:00.000Z',
      },
    ]);
    expect(attestation.digest).toBe(computeAttestationDigest(attestation.payload));
    expect(attestation.algorithm).toBe('ed25519');
    expect(attestation.publicKeyFingerprint).toBe(computePublicKeyFingerprint(SIGNING_KEYPAIR));

    expect(
      verifyAttestation(attestation, { publicKey: SIGNING_KEYPAIR.publicKey() }),
    ).toMatchObject({ valid: true });
  });

  it('resolves an escrow by contract id and is deterministic for a fixed clock', async () => {
    const { contractId } = await createPersistedEscrow();
    const service = new AttestationService({ now: () => FIXED_NOW });

    const first = await service.getEscrowStatusAttestation(contractId);
    const second = await service.getVerificationAttestation(contractId);

    expect(first.payload.contractId).toBe(contractId);
    expect(second).toEqual(first);
  });

  it('returns 404 for a missing escrow and 400 for an invalid identifier', async () => {
    const service = new AttestationService({ now: () => FIXED_NOW });

    await expect(
      service.getEscrowStatusAttestation(new Types.ObjectId().toHexString()),
    ).rejects.toMatchObject({ statusCode: StatusCodes.NOT_FOUND });
    await expect(service.getEscrowStatusAttestation('not-an-id')).rejects.toMatchObject({
      statusCode: StatusCodes.BAD_REQUEST,
    });
    await expect(service.getEscrowStatusAttestation('   ')).rejects.toBeInstanceOf(AppError);
  });

  it('returns 503 when the signing key is not configured', async () => {
    const { escrow } = await createPersistedEscrow();
    env.ESCROW_ATTESTATION_SECRET_KEY = undefined;

    try {
      const service = new AttestationService({ now: () => FIXED_NOW });
      await expect(service.getEscrowStatusAttestation(String(escrow._id))).rejects.toMatchObject({
        statusCode: StatusCodes.SERVICE_UNAVAILABLE,
      });
    } finally {
      env.ESCROW_ATTESTATION_SECRET_KEY = SIGNING_SECRET;
    }
  });
});
