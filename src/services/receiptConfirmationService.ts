/**
 * receiptConfirmationService.ts
 *
 * Cryptographically verifies recipient receipt confirmations signed with a
 * Stellar wallet (Freighter SEP-53 or raw Ed25519), binds the verified receipt
 * into an attestation hash, optionally submits it on-chain, persists it on the
 * Delivery document, and writes an audit trail record.
 *
 * Layering: Controller -> Service -> Repository -> Model.
 */

import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import { Keypair } from '@stellar/stellar-sdk';
import {
  DeliveryStatus,
  IDelivery,
  IRecipientReceipt,
  OnChainAttestationStatus,
  ReceiptSignatureEncoding,
} from '../models/Delivery';
import AuditLog from '../models/AuditLog';
import { deliveryRepository } from '../repositories/DeliveryRepository';
import env from '../config/env';
import logger from '../config/logger';
import AppError from '../utils/AppError';

// ─── Constants ─────────────────────────────────────────────────────────────────

/** SEP-53 domain-separation prefix prepended by Stellar wallets (e.g. Freighter). */
export const SEP53_PREFIX = 'Stellar Signed Message:\n';

/** Maximum allowed size of a decoded Ed25519 signature in bytes. */
const ED25519_SIGNATURE_BYTES = 64;

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface ReceiptChallenge {
  deliveryId: string;
  deliveryRef: string;
  timestamp: string;
  message: string;
  expiresAt: string;
}

export interface ConfirmReceiptInput {
  deliveryId: string;
  publicKey: string;
  timestamp: string | number;
  signature: string;
  message?: string;
  submitOnChain?: boolean;
  actorId?: string;
}

export interface ReceiptOnChainPayload {
  deliveryId: string;
  receiptHash: string;
  publicKey: string;
  timestamp: string;
  signature: string;
  encoding: ReceiptSignatureEncoding;
}

export interface ReceiptOnChainResult {
  status: OnChainAttestationStatus;
  txHash?: string;
  ledger?: number;
  error?: string;
}

/** Injectable seam for binding a verified receipt attestation on Soroban. */
export type ReceiptOnChainSubmitter = (
  payload: ReceiptOnChainPayload,
) => Promise<ReceiptOnChainResult>;

export interface ConfirmReceiptResult {
  delivery: IDelivery;
  receipt: IRecipientReceipt;
}

export interface SignatureVerificationResult {
  valid: boolean;
  encoding: ReceiptSignatureEncoding | null;
}

// ─── Pure helpers ──────────────────────────────────────────────────────────────

/**
 * Build the canonical human-readable message signed by a recipient's Stellar wallet.
 */
export function buildReceiptMessage(deliveryRef: string, timestampIso: string): string {
  return [
    'SwiftChain receipt confirmation',
    `Delivery: ${deliveryRef}`,
    `Timestamp: ${timestampIso}`,
  ].join('\n');
}

/**
 * Parse a caller-supplied timestamp (ISO-8601 string or epoch seconds/ms) into a `Date`.
 *
 * @throws {AppError} 400 when the timestamp cannot be parsed into a valid date.
 */
export function parseReceiptTimestamp(raw: string | number): Date {
  let date: Date;

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new AppError('Invalid receipt timestamp.', StatusCodes.BAD_REQUEST);
    }
    // Treat values below 1e12 as Unix seconds, otherwise milliseconds.
    const ms = raw < 1e12 ? raw * 1000 : raw;
    date = new Date(ms);
  } else {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new AppError('Receipt timestamp is required.', StatusCodes.BAD_REQUEST);
    }
    date = new Date(trimmed);
  }

  if (Number.isNaN(date.getTime())) {
    throw new AppError('Invalid receipt timestamp format.', StatusCodes.BAD_REQUEST);
  }

  return date;
}

/**
 * Verify that `signatureBase64` is a valid Ed25519 signature over `message`
 * produced by `publicKey`, accepting either raw UTF-8 bytes or SEP-53 hashed
 * messages (matching Freighter's `signMessage` output).
 */
export function verifyReceiptSignature(
  publicKey: string,
  message: string,
  signatureBase64: string,
): SignatureVerificationResult {
  let keypair: Keypair;
  try {
    keypair = Keypair.fromPublicKey(publicKey);
  } catch {
    return { valid: false, encoding: null };
  }

  let signature: Buffer;
  try {
    signature = Buffer.from(signatureBase64, 'base64');
  } catch {
    return { valid: false, encoding: null };
  }

  if (signature.length !== ED25519_SIGNATURE_BYTES) {
    return { valid: false, encoding: null };
  }

  const rawPayload = Buffer.from(message, 'utf8');
  try {
    if (keypair.verify(rawPayload, signature)) {
      return { valid: true, encoding: 'raw' };
    }
  } catch {
    // Fall through to SEP-53 verification.
  }

  const sep53Payload = crypto
    .createHash('sha256')
    .update(Buffer.concat([Buffer.from(SEP53_PREFIX, 'utf8'), rawPayload]))
    .digest();

  try {
    if (keypair.verify(sep53Payload, signature)) {
      return { valid: true, encoding: 'sep53' };
    }
  } catch {
    // Signature invalid under both encodings.
  }

  return { valid: false, encoding: null };
}

/**
 * Compute the deterministic SHA-256 attestation digest binding the receipt
 * metadata, delivery reference, signer key, and signature.
 */
export function computeReceiptHash(params: {
  deliveryId: string;
  publicKey: string;
  message: string;
  signature: string;
  encoding: ReceiptSignatureEncoding;
  timestampIso: string;
}): string {
  const canonical = JSON.stringify({
    schema: 'swiftchain.receipt.v1',
    deliveryId: params.deliveryId,
    publicKey: params.publicKey,
    message: params.message,
    signature: params.signature,
    encoding: params.encoding,
    timestamp: params.timestampIso,
  });

  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Default on-chain submitter used when no custom Soroban submitter is injected.
 * Returns `skipped` when no escrow contract is configured in `.env`.
 */
const defaultOnChainSubmitter: ReceiptOnChainSubmitter = async (
  payload: ReceiptOnChainPayload,
): Promise<ReceiptOnChainResult> => {
  const contractId = env.SOROBAN_ESCROW_CONTRACT_ID || env.ESCROW_CONTRACT_ID;
  if (!contractId) {
    return { status: 'skipped' };
  }

  // Record intent deterministically; live Soroban invocation is delegated to
  // the configured contract transaction pipeline when wired with a signer.
  logger.info(
    `[ReceiptConfirmationService] Prepared on-chain receipt attestation ` +
      `contract=${contractId} delivery=${payload.deliveryId} hash=${payload.receiptHash}`,
  );
  return { status: 'pending' };
};

// ─── Service ───────────────────────────────────────────────────────────────────

export class ReceiptConfirmationService {
  private onChainSubmitter: ReceiptOnChainSubmitter;

  constructor(submitter: ReceiptOnChainSubmitter = defaultOnChainSubmitter) {
    this.onChainSubmitter = submitter;
  }

  /** Replace the on-chain attestation submitter (used by integration wiring & tests). */
  setOnChainSubmitter(submitter: ReceiptOnChainSubmitter): void {
    this.onChainSubmitter = submitter;
  }

  /** Reset the on-chain submitter back to the environment-driven default. */
  resetOnChainSubmitter(): void {
    this.onChainSubmitter = defaultOnChainSubmitter;
  }

  /**
   * Generate a receipt-confirmation challenge message for the recipient wallet to sign.
   *
   * @throws {AppError} 400 invalid id / ineligible status · 404 not found · 409 terminal status.
   */
  async createReceiptChallenge(deliveryId: string): Promise<ReceiptChallenge> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', StatusCodes.BAD_REQUEST);
    }

    const delivery = await deliveryRepository.findById(deliveryId);
    if (!delivery) {
      throw new AppError('Delivery not found', StatusCodes.NOT_FOUND);
    }

    this.assertDeliveryEligible(delivery);

    const now = new Date();
    const timestamp = now.toISOString();
    const expiresAt = new Date(now.getTime() + env.RECEIPT_SIGNATURE_TTL_SECONDS * 1000);
    const deliveryRef = String(delivery._id);

    return {
      deliveryId: deliveryRef,
      deliveryRef,
      timestamp,
      message: buildReceiptMessage(deliveryRef, timestamp),
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * Verify a recipient's Stellar wallet signature over a delivery receipt
   * confirmation, persist it onto the delivery, optionally submit an on-chain
   * attestation, and record an audit log entry.
   *
   * @throws {AppError} 400 invalid id, key, timestamp, message mismatch, or ineligible status
   * @throws {AppError} 401 forged, corrupted, or mismatched wallet signature
   * @throws {AppError} 404 delivery not found
   * @throws {AppError} 409 delivery terminal or receipt already confirmed
   * @throws {AppError} 410 receipt signature timestamp expired
   */
  async confirmReceipt(input: ConfirmReceiptInput): Promise<ConfirmReceiptResult> {
    const { deliveryId, publicKey, timestamp, signature, submitOnChain = true, actorId } = input;

    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', StatusCodes.BAD_REQUEST);
    }

    // Validate Stellar public key format early so callers get a clear 400.
    try {
      Keypair.fromPublicKey(publicKey);
    } catch {
      throw new AppError('Invalid Stellar public key format.', StatusCodes.BAD_REQUEST);
    }

    const delivery = await deliveryRepository.findById(deliveryId);
    if (!delivery) {
      throw new AppError('Delivery not found', StatusCodes.NOT_FOUND);
    }

    this.assertDeliveryEligible(delivery);

    if (delivery.recipientReceipt?.verifiedAt) {
      throw new AppError(
        'Receipt confirmation has already been recorded for this delivery.',
        StatusCodes.CONFLICT,
      );
    }

    // Validate timestamp freshness & clock skew.
    const signedDate = parseReceiptTimestamp(timestamp);
    const signedMs = signedDate.getTime();
    const nowMs = Date.now();
    const ttlMs = env.RECEIPT_SIGNATURE_TTL_SECONDS * 1000;
    const maxFutureMs = env.RECEIPT_SIGNATURE_MAX_FUTURE_SKEW_SECONDS * 1000;

    if (nowMs - signedMs > ttlMs) {
      throw new AppError(
        'Receipt signature timestamp has expired. Request a new challenge and sign again.',
        StatusCodes.GONE,
      );
    }

    if (signedMs - nowMs > maxFutureMs) {
      throw new AppError(
        'Receipt signature timestamp is too far in the future.',
        StatusCodes.BAD_REQUEST,
      );
    }

    const timestampIso = signedDate.toISOString();
    const canonicalById = buildReceiptMessage(String(delivery._id), timestampIso);
    const acceptedMessages = new Set<string>([canonicalById]);
    if (delivery.deliveryId) {
      acceptedMessages.add(buildReceiptMessage(delivery.deliveryId, timestampIso));
    }
    if (delivery.trackingNumber) {
      acceptedMessages.add(buildReceiptMessage(delivery.trackingNumber, timestampIso));
    }

    const signedMessage = input.message ?? canonicalById;
    if (!acceptedMessages.has(signedMessage)) {
      throw new AppError(
        'Signed receipt message does not match the canonical delivery reference and timestamp.',
        StatusCodes.BAD_REQUEST,
      );
    }

    const verification = verifyReceiptSignature(publicKey, signedMessage, signature);
    if (!verification.valid || !verification.encoding) {
      logger.warn(
        `[ReceiptConfirmationService] Rejected wallet signature for delivery=${deliveryId} ` +
          `publicKey=${publicKey}`,
      );
      throw new AppError(
        'Invalid receipt signature: signature does not match the supplied public key and message.',
        StatusCodes.UNAUTHORIZED,
      );
    }

    const verifiedAt = new Date();
    const receiptHash = computeReceiptHash({
      deliveryId: String(delivery._id),
      publicKey,
      message: signedMessage,
      signature,
      encoding: verification.encoding,
      timestampIso,
    });

    let onChain: ReceiptOnChainResult = { status: 'skipped' };
    if (submitOnChain) {
      try {
        onChain = await this.onChainSubmitter({
          deliveryId: String(delivery._id),
          receiptHash,
          publicKey,
          timestamp: timestampIso,
          signature,
          encoding: verification.encoding,
        });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        logger.error(
          `[ReceiptConfirmationService] On-chain receipt submission failed for ` +
            `delivery=${deliveryId}: ${errorMessage}`,
        );
        onChain = { status: 'failed', error: errorMessage };
      }
    }

    const receipt: IRecipientReceipt = {
      publicKey,
      message: signedMessage,
      signature,
      encoding: verification.encoding,
      timestamp: signedDate,
      verifiedAt,
      receiptHash,
      onChainStatus: onChain.status,
      ...(onChain.txHash ? { onChainTxHash: onChain.txHash } : {}),
      ...(onChain.ledger !== undefined ? { onChainLedger: onChain.ledger } : {}),
      ...(onChain.error ? { onChainError: onChain.error } : {}),
    };

    const updated = await deliveryRepository.recordRecipientReceipt(deliveryId, receipt);
    if (!updated) {
      throw new AppError(
        'Receipt confirmation could not be recorded: delivery state changed or receipt already exists.',
        StatusCodes.CONFLICT,
      );
    }

    await this.writeAuditLog(updated, receipt, actorId);

    logger.info(
      `[ReceiptConfirmationService] Receipt confirmed — delivery=${deliveryId} ` +
        `publicKey=${publicKey} encoding=${verification.encoding} onChain=${onChain.status}`,
    );

    return { delivery: updated, receipt };
  }

  /**
   * Verify the integrity of a persisted `IRecipientReceipt` record.
   * Returns `false` if the signature or computed hash has been tampered with.
   */
  verifyStoredReceipt(deliveryId: string, receipt: IRecipientReceipt): boolean {
    if (
      !receipt ||
      !receipt.publicKey ||
      !receipt.message ||
      !receipt.signature ||
      !receipt.receiptHash ||
      !receipt.verifiedAt ||
      !receipt.timestamp
    ) {
      return false;
    }

    const expectedHash = computeReceiptHash({
      deliveryId,
      publicKey: receipt.publicKey,
      message: receipt.message,
      signature: receipt.signature,
      encoding: receipt.encoding,
      timestampIso: new Date(receipt.timestamp).toISOString(),
    });

    const actualBuf = Buffer.from(receipt.receiptHash, 'hex');
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    if (
      actualBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(actualBuf, expectedBuf)
    ) {
      return false;
    }

    return verifyReceiptSignature(receipt.publicKey, receipt.message, receipt.signature).valid;
  }

  private assertDeliveryEligible(delivery: IDelivery): void {
    if (
      delivery.status === DeliveryStatus.COMPLETED ||
      delivery.status === DeliveryStatus.CANCELLED
    ) {
      throw new AppError(
        `Cannot confirm receipt for a delivery in terminal status '${delivery.status}'.`,
        StatusCodes.CONFLICT,
      );
    }

    if (delivery.status !== DeliveryStatus.IN_PROGRESS) {
      throw new AppError(
        `Delivery is not eligible for receipt confirmation. Current status: '${delivery.status}'.`,
        StatusCodes.BAD_REQUEST,
      );
    }
  }

  private async writeAuditLog(
    delivery: IDelivery,
    receipt: IRecipientReceipt,
    actorId?: string,
  ): Promise<void> {
    try {
      await AuditLog.create({
        action: 'delivery.receipt_confirmed',
        actor: actorId && Types.ObjectId.isValid(actorId) ? new Types.ObjectId(actorId) : null,
        targetType: 'Delivery',
        targetId: delivery._id,
        description: `Recipient wallet receipt confirmed by ${receipt.publicKey}`,
        meta: {
          deliveryId: String(delivery._id),
          publicKey: receipt.publicKey,
          encoding: receipt.encoding,
          receiptHash: receipt.receiptHash,
          onChainStatus: receipt.onChainStatus,
          onChainTxHash: receipt.onChainTxHash ?? null,
          onChainLedger: receipt.onChainLedger ?? null,
          timestamp: receipt.timestamp.toISOString(),
        },
      });
    } catch (error) {
      logger.error(
        `[ReceiptConfirmationService] Failed to write audit log for delivery=${String(
          delivery._id,
        )}: ` + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const receiptConfirmationService = new ReceiptConfirmationService();
export default receiptConfirmationService;
