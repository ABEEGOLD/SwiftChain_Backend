/**
 * attestationService.ts
 *
 * Produces and verifies tamper-evident snapshots of persisted escrow status.
 *
 * ── Canonical attestation format ──────────────────────────────────────────
 * The payload is canonicalized as UTF-8 JSON with object keys sorted
 * lexicographically at every depth (arrays keep their order; dates are ISO
 * strings). The `digest` is the lowercase hex SHA-256 of that canonical JSON.
 * The `signature` is the base64-encoded Ed25519 signature over the raw 32
 * digest bytes. `algorithm` is always `ed25519`; `publicKeyFingerprint` is the
 * lowercase hex SHA-256 of the signer's raw 32-byte Ed25519 public key.
 *
 * This makes the proof independently verifiable: recompute the digest from
 * `payload`, confirm it matches `digest`, check the key fingerprint belongs to
 * a trusted attestation key, and verify the signature over the digest bytes.
 */

import crypto from 'crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import env from '../config/env';
import logger from '../config/logger';
import { EscrowStatus, IEscrow } from '../models/Escrow';
import { EscrowRepository, escrowRepository } from '../repositories/EscrowRepository';
import { AppError } from '../utils/AppError';

// ─── Constants & documented format ──────────────────────────────────────────

export const ATTESTATION_SCHEMA_VERSION = '1.0';
export const ATTESTATION_TYPE = 'escrow_status';
export const ATTESTATION_ALGORITHM = 'ed25519';
export const ATTESTATION_DIGEST_ALGORITHM = 'sha256';
export const ATTESTATION_CANONICAL_FORMAT =
  'UTF-8 JSON with object keys sorted lexicographically at every depth; ' +
  'digest = SHA-256 hex of canonical JSON; signature = base64 Ed25519 signature ' +
  'over the raw 32 digest bytes; publicKeyFingerprint = SHA-256 hex of the ' +
  'raw 32-byte Ed25519 public key.';

const HEX_64 = /^[a-f0-9]{64}$/i;
const STELLAR_SECRET_SEED = /^S[A-Z2-7]{55}$/;
const RAW_HEX_SEED = /^[0-9a-fA-F]{64}$/;

const ESCROW_ATTESTATION_SIGNING_KEY_ENV = 'ESCROW_ATTESTATION_SECRET_KEY';

// ─── Types ──────────────────────────────────────────────────────────────────

export type CanonicalJsonValue =
  | string
  | number
  | boolean
  | null
  | CanonicalJsonValue[]
  | { [key: string]: CanonicalJsonValue };

/** One transaction recorded on the escrow document in the signed snapshot. */
export interface EscrowAttestationTransaction {
  hash: string;
  type: string;
  ledger: number | null;
  recordedAt: string | null;
}

/** Canonical field ordering is applied at serialization time. */
export interface EscrowStatusAttestationPayload {
  schemaVersion: string;
  attestationType: string;
  escrowId: string;
  deliveryId: string;
  contractId: string | null;
  status: EscrowStatus;
  balance: {
    amount: number;
    assetCode: string;
    assetIssuer: string | null;
  };
  ledger: {
    lastSyncedLedger: number | null;
  };
  timestamps: {
    createdAt: string | null;
    updatedAt: string | null;
    lockedAt: string | null;
    releasedAt: string | null;
    refundedAt: string | null;
    expiresAt: string | null;
    resolvedAt: string | null;
  };
  transactions: EscrowAttestationTransaction[];
  issuedAt: string;
}

/** Signed attestation returned by verification endpoints. */
export interface EscrowStatusAttestation {
  payload: EscrowStatusAttestationPayload;
  digest: string;
  signature: string;
  algorithm: string;
  publicKeyFingerprint: string;
}

/** Generic signed payload shape produced by {@link AttestationService.signPayload}. */
export interface SignedAttestation<T extends object = Record<string, unknown>> {
  payload: T;
  digest: string;
  signature: string;
  algorithm: string;
  publicKeyFingerprint: string;
}

export interface AttestationVerificationOptions {
  /**
   * Signer public key used to verify the signature (Stellar `G...` address or
   * raw 32-byte hex/base64 public key). When omitted the configured
   * `ESCROW_ATTESTATION_SECRET_KEY` is used.
   */
  publicKey?: string | Keypair;
  /** Single expected public-key fingerprint (SHA-256 hex). */
  expectedFingerprint?: string;
  /** Allow-list of trusted public-key fingerprints (SHA-256 hex). */
  trustedFingerprints?: string[];
}

export interface AttestationVerificationResult {
  valid: boolean;
  digestMatches: boolean;
  signatureValid: boolean;
  fingerprintTrusted: boolean;
  /** Hex SHA-256 recomputed from the supplied payload. */
  computedDigest: string;
  /** Machine-readable failure reason when `valid` is false. */
  reason?: string;
}

export interface AttestationServiceOptions {
  escrowRepository?: EscrowRepository;
  /**
   * Override signing key source for tests or key rotation. Accepts a Stellar
   * secret seed (`S...`), a 64-character hex seed, a Keypair, or a function
   * returning one of those (undefined = read environment).
   */
  signingKey?: string | Keypair | (() => string | Keypair | undefined);
  now?: () => Date;
}

// ─── Canonicalization & digest helpers ──────────────────────────────────────

function canonicalizeValue(value: unknown, seen: Set<object>): CanonicalJsonValue {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Canonical JSON does not support non-finite numbers.');
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('Canonical JSON does not support cyclic arrays.');
    seen.add(value);
    const result = value.map((item) => (item === undefined ? null : canonicalizeValue(item, seen)));
    seen.delete(value);
    return result;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) throw new TypeError('Canonical JSON does not support cyclic objects.');
    seen.add(value);
    const source = value as Record<string, unknown>;
    const result: { [key: string]: CanonicalJsonValue } = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry === undefined) continue;
      result[key] = canonicalizeValue(entry, seen);
    }
    seen.delete(value);
    return result;
  }
  throw new TypeError(`Canonical JSON does not support values of type "${typeof value}".`);
}

/**
 * Return a recursively key-sorted JSON-compatible copy of an attestation
 * payload. Object key order in the input never changes the digest.
 */
export function canonicalizeAttestationPayload(payload: unknown): CanonicalJsonValue {
  return canonicalizeValue(payload, new Set<object>());
}

/** Serialize a payload in the documented canonical JSON format. */
export function canonicalSerializeAttestationPayload(payload: unknown): string {
  return JSON.stringify(canonicalizeAttestationPayload(payload));
}

/** Compute the lowercase hex SHA-256 digest of a payload's canonical JSON. */
export function computeAttestationDigest(payload: unknown): string {
  return crypto
    .createHash(ATTESTATION_DIGEST_ALGORITHM)
    .update(canonicalSerializeAttestationPayload(payload), 'utf8')
    .digest('hex');
}

// ─── Key handling helpers ───────────────────────────────────────────────────

function parseSigningKey(value: string): Keypair {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('Attestation signing key is empty.');

  if (STELLAR_SECRET_SEED.test(trimmed)) {
    return Keypair.fromSecret(trimmed);
  }
  if (RAW_HEX_SEED.test(trimmed)) {
    return Keypair.fromRawEd25519Seed(Buffer.from(trimmed, 'hex'));
  }

  // Also accept a base64-encoded 32-byte Ed25519 seed from secret managers.
  try {
    const raw = Buffer.from(trimmed, 'base64');
    if (raw.length === 32) {
      return Keypair.fromRawEd25519Seed(raw);
    }
  } catch {
    // Fall through to the descriptive error below.
  }

  throw new Error(
    'Attestation signing key must be a Stellar secret seed (S...), a 64-character hex seed, or a base64-encoded 32-byte seed.',
  );
}

function parsePublicKey(value: string): Keypair {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('Attestation public key is empty.');

  if (StrKey.isValidEd25519PublicKey(trimmed)) {
    return Keypair.fromPublicKey(trimmed);
  }
  if (RAW_HEX_SEED.test(trimmed)) {
    return Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(trimmed, 'hex')));
  }
  try {
    const raw = Buffer.from(trimmed, 'base64');
    if (raw.length === 32) {
      return Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(raw));
    }
  } catch {
    // Fall through to the descriptive error below.
  }

  throw new Error(
    'Attestation public key must be a Stellar public key (G...), a 64-character hex key, or a base64-encoded 32-byte key.',
  );
}

function resolvePublicKey(value: string | Keypair): Keypair {
  return value instanceof Keypair ? value : parsePublicKey(value);
}

/** SHA-256 hex fingerprint of a signer's raw 32-byte Ed25519 public key. */
export function computePublicKeyFingerprint(key: string | Keypair): string {
  const keypair = key instanceof Keypair ? key : parsePublicKey(key);
  return crypto.createHash('sha256').update(keypair.rawPublicKey()).digest('hex');
}

function resolveEnvSigningKey(): Keypair | null {
  const secret =
    env.ESCROW_ATTESTATION_SECRET_KEY?.trim() ||
    process.env[ESCROW_ATTESTATION_SIGNING_KEY_ENV]?.trim();
  if (!secret) return null;
  return parseSigningKey(secret);
}

function safeEqualHex(a: string, b: string): boolean {
  if (!HEX_64.test(a) || !HEX_64.test(b)) return false;
  const left = Buffer.from(a.toLowerCase(), 'hex');
  const right = Buffer.from(b.toLowerCase(), 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function decodeSignature(value: string): Buffer | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === 64) return decoded;
  }
  if (/^[0-9a-fA-F]{128}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'hex');
    if (decoded.length === 64) return decoded;
  }
  return null;
}

// ─── Payload builders ───────────────────────────────────────────────────────

function toIsoString(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Build the canonical attestation payload from a persisted Escrow document.
 * All fields come from the document; only `issuedAt` records the signing time.
 */
export function buildEscrowStatusAttestationPayload(
  escrow: IEscrow,
  issuedAt: Date = new Date(),
): EscrowStatusAttestationPayload {
  return {
    schemaVersion: ATTESTATION_SCHEMA_VERSION,
    attestationType: ATTESTATION_TYPE,
    escrowId: String(escrow._id),
    deliveryId: String(escrow.delivery),
    contractId: escrow.contractId ?? null,
    status: escrow.status,
    balance: {
      amount: escrow.amount,
      assetCode: escrow.assetCode ?? escrow.asset ?? '',
      assetIssuer: escrow.assetIssuer ?? null,
    },
    ledger: {
      lastSyncedLedger:
        typeof escrow.lastSyncedLedger === 'number' && Number.isFinite(escrow.lastSyncedLedger)
          ? escrow.lastSyncedLedger
          : null,
    },
    timestamps: {
      createdAt: toIsoString(escrow.createdAt),
      updatedAt: toIsoString(escrow.updatedAt),
      lockedAt: toIsoString(escrow.lockedAt),
      releasedAt: toIsoString(escrow.releasedAt),
      refundedAt: toIsoString(escrow.refundedAt),
      expiresAt: toIsoString(escrow.expiresAt),
      resolvedAt: toIsoString(escrow.resolvedAt),
    },
    transactions: (escrow.transactions ?? [])
      .filter((tx) => tx && typeof tx.hash === 'string' && tx.hash.trim().length > 0)
      .map((tx) => ({
        hash: tx.hash.trim(),
        type: tx.type,
        ledger: typeof tx.ledger === 'number' && Number.isFinite(tx.ledger) ? tx.ledger : null,
        recordedAt: toIsoString(tx.recordedAt),
      })),
    issuedAt: toIsoString(issuedAt) ?? new Date().toISOString(),
  };
}

// ─── Public verification helper ─────────────────────────────────────────────

const invalidVerification = (
  reason: string,
  computedDigest = '',
  overrides: Partial<AttestationVerificationResult> = {},
): AttestationVerificationResult => ({
  valid: false,
  digestMatches: false,
  signatureValid: false,
  fingerprintTrusted: false,
  computedDigest,
  reason,
  ...overrides,
});

/**
 * Validate a signed attestation's canonical digest, key fingerprint and
 * Ed25519 signature. Safe to call with untrusted input; malformed input
 * returns `{ valid: false, reason }` rather than throwing.
 *
 * If `publicKey` is omitted the backend's configured attestation key is used,
 * which also rejects attestations carrying any unknown key fingerprint.
 */
export function verifyAttestation(
  attestation: unknown,
  options: AttestationVerificationOptions = {},
): AttestationVerificationResult {
  if (!attestation || typeof attestation !== 'object' || Array.isArray(attestation)) {
    return invalidVerification('malformed_attestation');
  }
  const record = attestation as Record<string, unknown>;
  const payload = record.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return invalidVerification('malformed_attestation');
  }

  const digest = record.digest;
  const signature = record.signature;
  const algorithm = record.algorithm;
  const fingerprint = record.publicKeyFingerprint;
  if (
    typeof digest !== 'string' ||
    !HEX_64.test(digest) ||
    typeof signature !== 'string' ||
    signature.trim().length === 0 ||
    typeof algorithm !== 'string' ||
    typeof fingerprint !== 'string' ||
    !HEX_64.test(fingerprint)
  ) {
    return invalidVerification('malformed_attestation');
  }

  let computedDigest: string;
  try {
    computedDigest = computeAttestationDigest(payload);
  } catch {
    return invalidVerification('malformed_payload');
  }

  // Resolve the verification key: explicit publicKey wins, otherwise use the
  // configured backend attestation key so unknown signers are rejected.
  let keypair: Keypair | null = null;
  try {
    keypair =
      options.publicKey !== undefined
        ? resolvePublicKey(options.publicKey)
        : resolveEnvSigningKey();
  } catch {
    keypair = null;
  }
  if (!keypair) {
    return invalidVerification('verification_key_unavailable', computedDigest, {
      digestMatches: safeEqualHex(computedDigest, digest),
    });
  }

  const claimedFingerprint = fingerprint.toLowerCase();
  const keyFingerprint = computePublicKeyFingerprint(keypair);
  const explicitTrust = new Set<string>();
  if (options.expectedFingerprint) explicitTrust.add(options.expectedFingerprint.toLowerCase());
  for (const trusted of options.trustedFingerprints ?? []) {
    explicitTrust.add(trusted.toLowerCase());
  }
  const explicitTrustOk = explicitTrust.size === 0 || explicitTrust.has(claimedFingerprint);
  const fingerprintTrusted = safeEqualHex(claimedFingerprint, keyFingerprint) && explicitTrustOk;
  if (!fingerprintTrusted) {
    return invalidVerification('unknown_key_fingerprint', computedDigest);
  }

  if (algorithm.trim().toLowerCase() !== ATTESTATION_ALGORITHM) {
    return invalidVerification('unsupported_algorithm', computedDigest, {
      fingerprintTrusted,
    });
  }

  const digestMatches = safeEqualHex(computedDigest, digest);
  const signatureBytes = decodeSignature(signature);
  let signatureValid = false;
  if (signatureBytes) {
    try {
      signatureValid = keypair.verify(Buffer.from(digest, 'hex'), signatureBytes);
    } catch {
      signatureValid = false;
    }
  }

  if (!digestMatches) {
    return invalidVerification('digest_mismatch', computedDigest, {
      fingerprintTrusted,
      signatureValid,
    });
  }
  if (!signatureValid) {
    return invalidVerification('invalid_signature', computedDigest, {
      digestMatches: true,
      fingerprintTrusted,
    });
  }

  return {
    valid: true,
    digestMatches: true,
    signatureValid: true,
    fingerprintTrusted: true,
    computedDigest,
  };
}

/** Boolean convenience wrapper around {@link verifyAttestation}. */
export function isValidAttestation(
  attestation: unknown,
  options: AttestationVerificationOptions = {},
): boolean {
  return verifyAttestation(attestation, options).valid;
}

/** Alias kept for callers that describe the operation as signature verification. */
export const verifyAttestationSignature = verifyAttestation;

// ─── Service ────────────────────────────────────────────────────────────────

export class AttestationService {
  private readonly escrowRepository: EscrowRepository;
  private readonly signingKeyOption: AttestationServiceOptions['signingKey'];
  private readonly now: () => Date;

  constructor(options: AttestationServiceOptions = {}) {
    this.escrowRepository = options.escrowRepository ?? escrowRepository;
    this.signingKeyOption = options.signingKey;
    this.now = options.now ?? ((): Date => new Date());
  }

  /** Sign an already-built payload in the documented canonical format. */
  signPayload<T extends object>(payload: T): SignedAttestation<T> {
    const keypair = this.loadSigningKeyOrThrow();
    const digest = computeAttestationDigest(payload);
    const signature = keypair.sign(Buffer.from(digest, 'hex')).toString('base64');

    return {
      payload,
      digest,
      signature,
      algorithm: ATTESTATION_ALGORITHM,
      publicKeyFingerprint: computePublicKeyFingerprint(keypair),
    };
  }

  /** Sign a fully formed escrow status payload. */
  signEscrowStatusPayload(payload: EscrowStatusAttestationPayload): EscrowStatusAttestation {
    return this.signPayload(payload);
  }

  /**
   * Load the escrow from MongoDB (by ObjectId or contractId), build its
   * canonical status payload and return the signed attestation.
   */
  async getEscrowStatusAttestation(identifier: string): Promise<EscrowStatusAttestation> {
    const id = typeof identifier === 'string' ? identifier.trim() : '';
    if (!id) {
      throw new AppError('Escrow identifier is required.', StatusCodes.BAD_REQUEST);
    }
    if (!Types.ObjectId.isValid(id) && !id.startsWith('C')) {
      throw new AppError('Invalid escrow identifier format.', StatusCodes.BAD_REQUEST);
    }

    const escrow = await this.escrowRepository.findByIdOrContractId(id);
    if (!escrow) {
      throw new AppError('Escrow not found.', StatusCodes.NOT_FOUND);
    }

    const payload = buildEscrowStatusAttestationPayload(escrow, this.now());
    return this.signEscrowStatusPayload(payload);
  }

  /** Alias used by verification routes. */
  async getVerificationAttestation(identifier: string): Promise<EscrowStatusAttestation> {
    return this.getEscrowStatusAttestation(identifier);
  }

  /** Short alias for {@link getEscrowStatusAttestation}. */
  async getAttestation(identifier: string): Promise<EscrowStatusAttestation> {
    return this.getEscrowStatusAttestation(identifier);
  }

  /** Verify an attestation using the supplied key or this service's key. */
  verifyAttestation(
    attestation: unknown,
    options: AttestationVerificationOptions = {},
  ): AttestationVerificationResult {
    if (options.publicKey !== undefined) {
      return verifyAttestation(attestation, options);
    }

    let keypair: Keypair | null = null;
    try {
      keypair = this.tryLoadSigningKey();
    } catch {
      keypair = null;
    }

    if (!keypair) return verifyAttestation(attestation, options);
    return verifyAttestation(attestation, { ...options, publicKey: keypair });
  }

  /** Expose the public verification key metadata (never the secret). */
  getPublicKeyInfo(): {
    algorithm: string;
    publicKey: string;
    publicKeyFingerprint: string;
  } {
    const keypair = this.loadSigningKeyOrThrow();
    return {
      algorithm: ATTESTATION_ALGORITHM,
      publicKey: keypair.publicKey(),
      publicKeyFingerprint: computePublicKeyFingerprint(keypair),
    };
  }

  private tryLoadSigningKey(): Keypair | null {
    let value: string | Keypair | undefined;
    if (typeof this.signingKeyOption === 'function') {
      value = this.signingKeyOption();
    } else if (this.signingKeyOption !== undefined) {
      value = this.signingKeyOption;
    } else {
      return resolveEnvSigningKey();
    }

    if (value === undefined) return resolveEnvSigningKey();
    if (value instanceof Keypair) return value;
    return parseSigningKey(value);
  }

  private loadSigningKeyOrThrow(): Keypair {
    let keypair: Keypair | null;
    try {
      keypair = this.tryLoadSigningKey();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown key parsing error';
      logger.error(`[AttestationService] Invalid escrow attestation signing key: ${message}`);
      throw new AppError(
        'Escrow attestation signing key is invalid. Check ESCROW_ATTESTATION_SECRET_KEY.',
        StatusCodes.SERVICE_UNAVAILABLE,
      );
    }

    if (!keypair) {
      throw new AppError(
        'Escrow attestation signing is not configured: set ESCROW_ATTESTATION_SECRET_KEY.',
        StatusCodes.SERVICE_UNAVAILABLE,
      );
    }
    return keypair;
  }
}

export const attestationService = new AttestationService();
export default attestationService;

/** Convenience helper that signs a payload using the configured key. */
export function signAttestation<T extends object>(
  payload: T,
  options: AttestationServiceOptions = {},
): SignedAttestation<T> {
  return new AttestationService(options).signPayload(payload);
}

/** Convenience helper that signs the persisted escrow's status payload. */
export async function createEscrowStatusAttestation(
  identifier: string,
): Promise<EscrowStatusAttestation> {
  return attestationService.getEscrowStatusAttestation(identifier);
}

/** Descriptive alias for the public verification helper. */
export const verifySignedAttestation = verifyAttestation;
export const computeAttestationPublicKeyFingerprint = computePublicKeyFingerprint;
