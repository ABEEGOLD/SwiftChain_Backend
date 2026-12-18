import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import mongoose from 'mongoose';
import { Evidence, EvidenceHashAlgorithm, IEvidence } from '../models/Evidence';
import { getStorageDriver } from './storage.service';
import { recordEvidenceHash } from './disputeService';
import env from '../config/env';
import AppError from '../utils/AppError';
import logger from '../config/logger';

// ─── Constraints ───────────────────────────────────────────────────────────────

/** MIME types accepted for dispute evidence uploads. */
export const ALLOWED_EVIDENCE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'video/quicktime',
  'application/pdf',
] as const;

// ─── DTOs ──────────────────────────────────────────────────────────────────────

export interface UploadEvidenceInput {
  disputeId: string;
  uploadedBy: string;
  originalName: string;
  mimeType: string;
  buffer: Buffer;
  sizeBytes: number;
}

/** Hash algorithm used to anchor uploaded evidence bytes. */
export const EVIDENCE_HASH_ALGORITHM: EvidenceHashAlgorithm = 'sha256';

export interface EvidenceVerificationResult {
  evidenceId: string;
  url: string;
  storageKey: string;
  storedHash: string | null;
  recomputedHash: string | null;
  hashAlgorithm: EvidenceHashAlgorithm;
  verified: boolean;
  reason?: 'missing_hash' | 'missing_object' | 'hash_mismatch';
}

// ─── Hash helpers ────────────────────────────────────────────────────────────

/** Compute the stable SHA-256 content hash of a file buffer. */
export const computeEvidenceContentHash = (buffer: Buffer): string =>
  crypto.createHash(EVIDENCE_HASH_ALGORITHM).update(buffer).digest('hex');

/**
 * Recompute the hash of `buffer` and compare it with the hash stored on the
 * evidence record using a constant-time comparison.
 */
export const verifyEvidenceContentHash = (
  evidence: Pick<IEvidence, 'contentHash'>,
  buffer: Buffer,
): boolean => {
  if (!evidence.contentHash) return false;
  const expectedHash = evidence.contentHash.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedHash)) return false;
  const recomputedHash = computeEvidenceContentHash(buffer);
  const actualBuffer = Buffer.from(expectedHash, 'hex');
  const recomputedBuffer = Buffer.from(recomputedHash, 'hex');
  return (
    actualBuffer.length === recomputedBuffer.length &&
    actualBuffer.length > 0 &&
    crypto.timingSafeEqual(actualBuffer, recomputedBuffer)
  );
};

// ─── Service ───────────────────────────────────────────────────────────────────

/**
 * Validate, persist, and register a piece of dispute evidence.
 *
 * Business rules enforced here:
 *  - `disputeId` must be a well-formed ObjectId.
 *  - MIME type must be in the accepted allow-list.
 *  - File size must not exceed `UPLOAD_MAX_FILE_SIZE_MB`.
 *  - The file bytes are written to the configured storage driver (local disk
 *    or S3) before the metadata row is persisted, so a DB record never
 *    references a file that failed to upload.
 */
export const uploadEvidence = async (input: UploadEvidenceInput): Promise<IEvidence> => {
  const { disputeId, uploadedBy, originalName, mimeType, buffer, sizeBytes } = input;

  if (!mongoose.Types.ObjectId.isValid(disputeId)) {
    throw new AppError('Invalid disputeId format.', StatusCodes.BAD_REQUEST);
  }

  if (
    !ALLOWED_EVIDENCE_MIME_TYPES.includes(mimeType as (typeof ALLOWED_EVIDENCE_MIME_TYPES)[number])
  ) {
    throw new AppError(
      `Unsupported file type "${mimeType}". Allowed types: ${ALLOWED_EVIDENCE_MIME_TYPES.join(
        ', ',
      )}.`,
      StatusCodes.UNSUPPORTED_MEDIA_TYPE,
    );
  }

  const maxBytes = env.UPLOAD_MAX_FILE_SIZE_MB * 1024 * 1024;
  if (sizeBytes > maxBytes) {
    throw new AppError(
      `File exceeds the maximum allowed size of ${env.UPLOAD_MAX_FILE_SIZE_MB}MB.`,
      StatusCodes.REQUEST_TOO_LONG,
    );
  }

  const contentHash = computeEvidenceContentHash(buffer);
  const driver = getStorageDriver();
  const stored = await driver.upload(buffer, originalName, mimeType);

  const evidence = await Evidence.create({
    disputeId,
    uploadedBy,
    storageDriver: env.UPLOAD_STORAGE_DRIVER,
    storageKey: stored.key,
    url: stored.url,
    originalName,
    mimeType,
    sizeBytes,
    contentHash,
    hashAlgorithm: EVIDENCE_HASH_ALGORITHM,
  });

  await recordEvidenceHash({
    disputeId,
    evidenceId: String(evidence._id),
    url: evidence.url,
    contentHash,
    hashAlgorithm: EVIDENCE_HASH_ALGORITHM,
  });

  logger.info(
    `[Evidence] Uploaded — disputeId=${disputeId} uploadedBy=${uploadedBy} ` +
      `key=${stored.key} sizeBytes=${sizeBytes} sha256=${contentHash}`,
  );

  return evidence;
};

/**
 * List evidence records linked to a dispute, newest first.
 */
export const getEvidenceForDispute = async (disputeId: string): Promise<IEvidence[]> => {
  if (!mongoose.Types.ObjectId.isValid(disputeId)) {
    throw new AppError('Invalid disputeId format.', StatusCodes.BAD_REQUEST);
  }

  return Evidence.find({ disputeId }).sort({ createdAt: -1 });
};

/**
 * Read the stored bytes for a single evidence record, recompute its SHA-256
 * hash, and compare it with the hash persisted at upload time.
 */
export const verifyStoredEvidence = async (
  evidence: IEvidence,
): Promise<EvidenceVerificationResult> => {
  const base = {
    evidenceId: String(evidence._id),
    url: evidence.url,
    storageKey: evidence.storageKey,
    storedHash: evidence.contentHash ?? null,
    hashAlgorithm: evidence.hashAlgorithm ?? EVIDENCE_HASH_ALGORITHM,
  };

  if (!evidence.contentHash) {
    return {
      ...base,
      recomputedHash: null,
      verified: false,
      reason: 'missing_hash',
    };
  }

  let bytes: Buffer;
  try {
    bytes = await getStorageDriver().read(evidence.storageKey);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.warn(
      `[Evidence] Could not read stored object for evidence ${base.evidenceId}: ${message}`,
    );
    return {
      ...base,
      recomputedHash: null,
      verified: false,
      reason: 'missing_object',
    };
  }

  const recomputedHash = computeEvidenceContentHash(bytes);
  const verified = verifyEvidenceContentHash(evidence, bytes);

  return {
    ...base,
    recomputedHash,
    verified,
    ...(verified ? {} : { reason: 'hash_mismatch' as const }),
  };
};

/**
 * Verify every evidence record linked to a dispute against the bytes currently
 * held in storage.
 */
export const verifyEvidenceForDispute = async (
  disputeId: string,
): Promise<EvidenceVerificationResult[]> => {
  const evidence = await getEvidenceForDispute(disputeId);
  return Promise.all(evidence.map((item) => verifyStoredEvidence(item)));
};
