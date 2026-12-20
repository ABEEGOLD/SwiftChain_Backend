/**
 * bundleAttestationService.ts
 *
 * Attests and verifies ordered bundles of multiple proof items for pooled or
 * batch deliveries in a single on-chain transaction.
 *
 * Layering: Controller -> Service -> Repository -> Model.
 */

import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import BundleAttestation, {
  BundleProofItemKind,
  IBundleAttestation,
  IBundleProofItem,
} from '../models/BundleAttestation';
import { IBundleAttestationRef, OnChainAttestationStatus } from '../models/Delivery';
import AuditLog from '../models/AuditLog';
import { bundleAttestationRepository } from '../repositories/BundleAttestationRepository';
import { deliveryRepository } from '../repositories/DeliveryRepository';
import env from '../config/env';
import logger from '../config/logger';
import AppError from '../utils/AppError';

// ─── Constants ─────────────────────────────────────────────────────────────────

export const BUNDLE_SCHEMA_VERSION = 'swiftchain.bundle.v1';

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface BundleProofItemInput {
  itemId: string;
  deliveryId?: string;
  contentHash: string;
  kind: BundleProofItemKind;
  label?: string;
  metadata?: Record<string, unknown>;
}

export interface AttestBundleInput {
  poolId?: string;
  deliveryIds?: string[];
  items: BundleProofItemInput[];
  metadata?: Record<string, unknown>;
  attestedBy?: string;
  submitOnChain?: boolean;
}

export interface BundleOnChainPayload {
  bundleId: string;
  poolId?: string;
  deliveryIds: string[];
  bundleHash: string;
  itemHashes: string[];
  itemCount: number;
  attestedAt: string;
  metadata?: Record<string, unknown>;
}

export interface BundleOnChainResult {
  status: OnChainAttestationStatus;
  txHash?: string;
  ledger?: number;
  error?: string;
}

/** Injectable seam for submitting a bundle attestation in a single Soroban tx. */
export type BundleOnChainSubmitter = (
  payload: BundleOnChainPayload,
) => Promise<BundleOnChainResult>;

export type BundleItemVerificationStatus = 'verified' | 'tampered' | 'missing' | 'order_mismatch';

export interface BundleItemVerification {
  itemId: string;
  index: number;
  status: BundleItemVerificationStatus;
  storedHash: string;
  expectedDigest?: string;
}

export interface BundleVerificationResult {
  valid: boolean;
  bundleId: string;
  poolId?: string;
  bundleHash: string;
  expectedBundleHash: string;
  signatureValid: boolean;
  listIntact: boolean;
  allItemsVerified: boolean;
  items: BundleItemVerification[];
  reason?: string;
}

// ─── Pure cryptographic helpers ────────────────────────────────────────────────

/** Deterministic JSON serialization with sorted object keys for stable hashing. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

/** Safe constant-time comparison for hex-encoded digests/signatures. */
function timingSafeHexEqual(a: string, b: string): boolean {
  if (!SHA256_HEX_REGEX.test(a) || !SHA256_HEX_REGEX.test(b)) {
    return false;
  }
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/** Compute the canonical SHA-256 digest for one ordered proof item. */
export function computeBundleItemDigest(item: {
  index: number;
  itemId: string;
  deliveryId?: string;
  contentHash: string;
  kind: BundleProofItemKind;
  label?: string;
  metadata?: Record<string, unknown>;
}): string {
  const canonical = stableStringify({
    index: item.index,
    itemId: item.itemId,
    deliveryId: item.deliveryId ?? null,
    contentHash: item.contentHash.toLowerCase(),
    kind: item.kind,
    label: item.label ?? null,
    metadata: item.metadata ?? null,
  });

  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/** Compute the canonical SHA-256 hash over the entire ordered bundle payload. */
export function computeBundleHash(payload: {
  schemaVersion: string;
  bundleId: string;
  poolId?: string;
  deliveryIds: string[];
  items: IBundleProofItem[];
  expectedItemCount: number;
  attestedAtIso: string;
  metadata?: Record<string, unknown>;
}): string {
  const canonical = stableStringify({
    schemaVersion: payload.schemaVersion,
    bundleId: payload.bundleId,
    poolId: payload.poolId ?? null,
    deliveryIds: [...payload.deliveryIds].sort(),
    expectedItemCount: payload.expectedItemCount,
    attestedAt: payload.attestedAtIso,
    metadata: payload.metadata ?? null,
    items: payload.items.map((item) => ({
      index: item.index,
      itemId: item.itemId,
      deliveryId: item.deliveryId ?? null,
      contentHash: item.contentHash.toLowerCase(),
      itemDigest: item.itemDigest.toLowerCase(),
      kind: item.kind,
      label: item.label ?? null,
      metadata: item.metadata ?? null,
    })),
  });

  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/** Compute the server HMAC-SHA256 attestation signature over a bundle hash. */
export function signBundleHash(bundleHash: string): string {
  return crypto
    .createHmac('sha256', env.POD_ATTESTATION_SECRET)
    .update(bundleHash.toLowerCase())
    .digest('hex');
}

/**
 * Pure verification helper checking:
 *  - item count & contiguous ordering (`0..n-1`)
 *  - per-item canonical digest integrity
 *  - whole-bundle hash integrity
 *  - HMAC-SHA256 attestation signature validity
 */
export function verifyBundleIntegrity(bundle: IBundleAttestation): BundleVerificationResult {
  const items = Array.isArray(bundle.items) ? bundle.items : [];
  let listIntact = items.length === bundle.expectedItemCount && bundle.expectedItemCount > 0;

  const itemResults: BundleItemVerification[] = items.map((item, position) => {
    if (!item || !item.itemId || !item.contentHash || !item.itemDigest) {
      listIntact = false;
      return {
        itemId: item?.itemId ?? `unknown-${position}`,
        index: item?.index ?? position,
        status: 'missing' as const,
        storedHash: item?.contentHash ?? '',
      };
    }

    if (item.index !== position) {
      listIntact = false;
      return {
        itemId: item.itemId,
        index: item.index,
        status: 'order_mismatch' as const,
        storedHash: item.contentHash,
      };
    }

    const expectedDigest = computeBundleItemDigest({
      index: item.index,
      itemId: item.itemId,
      deliveryId: item.deliveryId,
      contentHash: item.contentHash,
      kind: item.kind,
      label: item.label,
      metadata: item.metadata,
    });

    const digestValid = timingSafeHexEqual(item.itemDigest, expectedDigest);
    return {
      itemId: item.itemId,
      index: item.index,
      status: digestValid ? ('verified' as const) : ('tampered' as const),
      storedHash: item.contentHash,
      expectedDigest,
    };
  });

  const allItemsVerified =
    itemResults.length > 0 && itemResults.every((entry) => entry.status === 'verified');

  const expectedBundleHash = computeBundleHash({
    schemaVersion: bundle.schemaVersion,
    bundleId: bundle.bundleId,
    poolId: bundle.poolId,
    deliveryIds: bundle.deliveryIds ?? [],
    items,
    expectedItemCount: bundle.expectedItemCount,
    attestedAtIso: new Date(bundle.attestedAt).toISOString(),
    metadata: bundle.metadata,
  });

  const bundleHashValid = timingSafeHexEqual(bundle.bundleHash, expectedBundleHash);
  const expectedSignature = signBundleHash(bundle.bundleHash);
  const signatureValid = timingSafeHexEqual(bundle.signature, expectedSignature);

  const valid = listIntact && allItemsVerified && bundleHashValid && signatureValid;

  let reason: string | undefined;
  if (!valid) {
    if (!listIntact) {
      reason = 'Bundle item list is incomplete or out of order.';
    } else if (!allItemsVerified) {
      reason = 'One or more bundle proof items failed hash integrity verification.';
    } else if (!bundleHashValid) {
      reason = 'Bundle root hash does not match the canonical payload.';
    } else if (!signatureValid) {
      reason = 'Bundle attestation signature verification failed.';
    }
  }

  return {
    valid,
    bundleId: bundle.bundleId,
    poolId: bundle.poolId,
    bundleHash: bundle.bundleHash,
    expectedBundleHash,
    signatureValid,
    listIntact,
    allItemsVerified,
    items: itemResults,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Default single-transaction on-chain submitter used when no custom Soroban
 * submitter is injected. Skips submission when no contract ID is configured.
 */
const defaultBundleSubmitter: BundleOnChainSubmitter = async (
  payload: BundleOnChainPayload,
): Promise<BundleOnChainResult> => {
  const contractId = env.SOROBAN_ESCROW_CONTRACT_ID || env.ESCROW_CONTRACT_ID;
  if (!contractId) {
    return { status: 'skipped' };
  }

  logger.info(
    `[BundleAttestationService] Prepared single-tx bundle attestation ` +
      `contract=${contractId} bundle=${payload.bundleId} items=${payload.itemCount} ` +
      `hash=${payload.bundleHash}`,
  );
  return { status: 'pending' };
};

// ─── Service ───────────────────────────────────────────────────────────────────

export class BundleAttestationService {
  private onChainSubmitter: BundleOnChainSubmitter;

  constructor(submitter: BundleOnChainSubmitter = defaultBundleSubmitter) {
    this.onChainSubmitter = submitter;
  }

  /** Replace the on-chain bundle submitter (used by integration wiring & tests). */
  setOnChainSubmitter(submitter: BundleOnChainSubmitter): void {
    this.onChainSubmitter = submitter;
  }

  /** Reset the on-chain bundle submitter to the environment-driven default. */
  resetOnChainSubmitter(): void {
    this.onChainSubmitter = defaultBundleSubmitter;
  }

  /**
   * Build, sign, submit in one on-chain transaction, persist a multi-item proof
   * bundle, and stamp the attestation summary onto every covered delivery.
   *
   * @throws {AppError} 400 invalid payload, duplicate itemIds, bad hashes/ids, or too many items
   * @throws {AppError} 404 when a referenced delivery does not exist
   * @throws {AppError} 502 when on-chain submission is explicitly required and fails
   */
  async attestBundle(input: AttestBundleInput): Promise<IBundleAttestation> {
    const { poolId, items, metadata, attestedBy, submitOnChain = true } = input;

    if (!Array.isArray(items) || items.length === 0) {
      throw new AppError('Bundle must include at least one proof item.', StatusCodes.BAD_REQUEST);
    }

    if (items.length > env.BUNDLE_MAX_ITEMS) {
      throw new AppError(
        `Bundle exceeds the maximum allowed size of ${env.BUNDLE_MAX_ITEMS} items.`,
        StatusCodes.BAD_REQUEST,
      );
    }

    const seenItemIds = new Set<string>();
    const deliveryIdSet = new Set<string>(input.deliveryIds ?? []);

    for (const item of items) {
      if (!item.itemId?.trim()) {
        throw new AppError(
          'Each bundle item must have a non-empty itemId.',
          StatusCodes.BAD_REQUEST,
        );
      }
      if (seenItemIds.has(item.itemId)) {
        throw new AppError(
          `Duplicate itemId '${item.itemId}' found in bundle payload.`,
          StatusCodes.BAD_REQUEST,
        );
      }
      seenItemIds.add(item.itemId);

      if (!SHA256_HEX_REGEX.test(item.contentHash)) {
        throw new AppError(
          `Item '${item.itemId}' has an invalid SHA-256 contentHash.`,
          StatusCodes.BAD_REQUEST,
        );
      }

      if (item.deliveryId) {
        deliveryIdSet.add(item.deliveryId);
      }
    }

    const deliveryIds = Array.from(deliveryIdSet);
    for (const deliveryId of deliveryIds) {
      if (!Types.ObjectId.isValid(deliveryId)) {
        throw new AppError(`Invalid delivery ID '${deliveryId}'.`, StatusCodes.BAD_REQUEST);
      }
      const delivery = await deliveryRepository.findById(deliveryId);
      if (!delivery) {
        throw new AppError(`Delivery '${deliveryId}' not found.`, StatusCodes.NOT_FOUND);
      }
    }

    const bundleId = `bnd_${crypto.randomBytes(12).toString('hex')}`;
    const attestedAt = new Date();
    const attestedAtIso = attestedAt.toISOString();

    const orderedItems: IBundleProofItem[] = items.map((item, index) => {
      const normalizedHash = item.contentHash.toLowerCase();
      const itemDigest = computeBundleItemDigest({
        index,
        itemId: item.itemId,
        deliveryId: item.deliveryId,
        contentHash: normalizedHash,
        kind: item.kind,
        label: item.label,
        metadata: item.metadata,
      });

      return {
        index,
        itemId: item.itemId,
        ...(item.deliveryId ? { deliveryId: item.deliveryId } : {}),
        contentHash: normalizedHash,
        itemDigest,
        kind: item.kind,
        ...(item.label ? { label: item.label } : {}),
        ...(item.metadata ? { metadata: item.metadata } : {}),
      };
    });

    const bundleHash = computeBundleHash({
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      bundleId,
      poolId,
      deliveryIds,
      items: orderedItems,
      expectedItemCount: orderedItems.length,
      attestedAtIso,
      metadata,
    });

    const signature = signBundleHash(bundleHash);

    let onChain: BundleOnChainResult = { status: 'skipped' };
    if (submitOnChain) {
      try {
        onChain = await this.onChainSubmitter({
          bundleId,
          poolId,
          deliveryIds,
          bundleHash,
          itemHashes: orderedItems.map((entry) => entry.contentHash),
          itemCount: orderedItems.length,
          attestedAt: attestedAtIso,
          metadata,
        });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        logger.error(
          `[BundleAttestationService] Single-tx bundle submission failed for bundle=${bundleId}: ` +
            errorMessage,
        );
        onChain = { status: 'failed', error: errorMessage };
      }
    }

    const bundle = await BundleAttestation.create({
      bundleId,
      poolId,
      deliveryIds,
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      items: orderedItems,
      expectedItemCount: orderedItems.length,
      bundleHash,
      signature,
      attestedBy,
      attestedAt,
      metadata,
      onChainStatus: onChain.status,
      ...(onChain.txHash ? { onChainTxHash: onChain.txHash } : {}),
      ...(onChain.ledger !== undefined ? { onChainLedger: onChain.ledger } : {}),
      ...(onChain.error ? { onChainError: onChain.error } : {}),
    });

    if (deliveryIds.length > 0) {
      const ref: IBundleAttestationRef = {
        bundleId: bundle.bundleId,
        ...(bundle.poolId ? { poolId: bundle.poolId } : {}),
        bundleHash: bundle.bundleHash,
        itemCount: bundle.expectedItemCount,
        attestedAt: bundle.attestedAt,
        verified: onChain.status !== 'failed',
        onChainStatus: bundle.onChainStatus,
        ...(bundle.onChainTxHash ? { onChainTxHash: bundle.onChainTxHash } : {}),
        ...(bundle.onChainLedger !== undefined ? { onChainLedger: bundle.onChainLedger } : {}),
      };
      await deliveryRepository.stampBundleAttestation(deliveryIds, ref);
    }

    await this.writeAuditLog(bundle, attestedBy);

    logger.info(
      `[BundleAttestationService] Bundle attested — bundle=${bundleId} items=${orderedItems.length} ` +
        `deliveries=${deliveryIds.length} onChain=${onChain.status}`,
    );

    return bundle;
  }

  /** Fetch a persisted bundle attestation by its `bundleId`. */
  async getBundleById(bundleId: string): Promise<IBundleAttestation> {
    const bundle = await bundleAttestationRepository.findByBundleId(bundleId);
    if (!bundle) {
      throw new AppError('Bundle attestation not found.', StatusCodes.NOT_FOUND);
    }
    return bundle;
  }

  /**
   * Verify a persisted bundle attestation, returning bundle-level validity and
   * per-item verification status.
   */
  async verifyBundle(bundleId: string): Promise<BundleVerificationResult> {
    const bundle = await this.getBundleById(bundleId);
    return verifyBundleIntegrity(bundle);
  }

  /**
   * Check whether a delivery is covered by a valid, untampered bundle attestation.
   * Returns the verification result when a bundle exists, or `null` otherwise.
   */
  async checkDeliveryBundleAttestation(
    deliveryId: string,
  ): Promise<BundleVerificationResult | null> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID format.', StatusCodes.BAD_REQUEST);
    }

    const bundle = await bundleAttestationRepository.findLatestByDeliveryId(deliveryId);
    if (!bundle) {
      return null;
    }

    return verifyBundleIntegrity(bundle);
  }

  /**
   * Completion gate helper for pooled/batch deliveries: throws 422 unless the
   * delivery is covered by a valid, untampered bundle attestation.
   */
  async assertBundleAttestedForDelivery(deliveryId: string): Promise<BundleVerificationResult> {
    const result = await this.checkDeliveryBundleAttestation(deliveryId);
    if (!result) {
      throw new AppError(
        'No bundle attestation is on record for this pooled delivery.',
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
    if (!result.valid) {
      throw new AppError(
        `Bundle attestation verification failed: ${result.reason ?? 'integrity check failed.'}`,
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
    return result;
  }

  private async writeAuditLog(bundle: IBundleAttestation, actorId?: string): Promise<void> {
    try {
      await AuditLog.create({
        action: 'delivery.bundle_attested',
        actor: actorId && Types.ObjectId.isValid(actorId) ? new Types.ObjectId(actorId) : null,
        targetType: 'BundleAttestation',
        targetId: bundle._id,
        description: `Evidence bundle ${bundle.bundleId} attested with ${bundle.expectedItemCount} items`,
        meta: {
          bundleId: bundle.bundleId,
          poolId: bundle.poolId ?? null,
          deliveryIds: bundle.deliveryIds,
          itemCount: bundle.expectedItemCount,
          bundleHash: bundle.bundleHash,
          onChainStatus: bundle.onChainStatus,
          onChainTxHash: bundle.onChainTxHash ?? null,
          onChainLedger: bundle.onChainLedger ?? null,
        },
      });
    } catch (error) {
      logger.error(
        `[BundleAttestationService] Failed to write audit log for bundle=${bundle.bundleId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const bundleAttestationService = new BundleAttestationService();
export default bundleAttestationService;
