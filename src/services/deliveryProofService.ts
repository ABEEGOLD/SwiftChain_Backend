/**
 * deliveryProofService.ts
 *
 * Backend-orchestrated on-chain completion submission (issue #373).
 *
 * Once a handoff QR verification succeeds (`verifyHandoffQr`), the delivery
 * completion is recorded on-chain automatically: this service builds the
 * escrow release transaction with {@link EscrowTransactionBuilder}, signs it
 * with the backend completion signer, submits it, and only then marks the
 * delivery completed locally.
 *
 * ── Completion policy (documented per #373) ────────────────────────────────
 * A delivery is NEVER marked `completed` locally without confirmed on-chain
 * success. While submission is pending, retrying, or escalated to the DLQ,
 * the delivery stays `in_progress` (with `handoffTokenUsedAt` recording the
 * verified handoff). The verified handoff itself is not undone by a
 * submission failure: the QR token stays consumed, the failure is escalated
 * to the DLQ with everything needed to retry, and the caller still gets a
 * successful verification response carrying the completion outcome.
 *
 * ── Idempotency ────────────────────────────────────────────────────────────
 * Submission is claimed atomically on the delivery document
 * (`onChainCompletion.status: 'pending'` via a conditional update). A
 * replayed verification, a concurrent trigger, or a DLQ retry racing the
 * original attempt therefore cannot double-submit: losers observe the
 * existing claim/outcome and return it. A claim left `pending` by a crashed
 * process may be reclaimed after {@link DEFAULT_STALE_CLAIM_MS}; the escrow
 * contract remains the ultimate guard, since a second release of the same
 * reference is rejected on-chain. An ambiguous outcome (the transaction may
 * have landed but could not be confirmed) is never resubmitted blindly: it
 * goes to the DLQ with the transaction hash for manual verification.
 *
 * ── Signing ────────────────────────────────────────────────────────────────
 * The backend signer is `DELIVERY_COMPLETION_SIGNER_SECRET`; its account
 * must be authorised by the escrow contract to release (contract admin).
 * Without it, submissions escalate to the DLQ instead of completing locally.
 * The secret is never logged or stored in the DLQ payload.
 *
 * Submission goes through the injectable {@link CompletionSubmissionRpcClient}
 * seam (mirroring the `ProofAttestationRpcClient` pattern), so tests drive
 * success / transient failure / unrecoverable failure with a fake RPC and no
 * network.
 */

import { Account, Keypair, Transaction, rpc as StellarRpc } from '@stellar/stellar-sdk';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import env from '../config/env';
import logger from '../config/logger';
import Delivery, { DeliveryStatus, IDelivery } from '../models/Delivery';
import { DeliveryMilestone } from '../models/DeliveryEvent';
import Escrow, { EscrowLockStatus, EscrowStatus } from '../models/Escrow';
import AppError from '../utils/AppError';
import { sleep, withRetry } from '../utils/rpcRetry';
import { dlqService } from './dlqService';
import { EscrowTransactionBuilder } from './escrowTransactionBuilder';
import { createSorobanRpcClient } from '../config/stellar';
import type { ISorobanRpcClient } from './providers/sorobanRpcClient';

// ─── Types ───────────────────────────────────────────────────────────────────

/** Everything the submission seam needs to build, sign and submit one release. */
export interface CompletionSubmissionInput {
  /** MongoDB `_id` of the delivery being completed. */
  deliveryId: string;
  /** Escrow reference the contract stores funds under (delivery business key). */
  escrowReference: string;
  /** Backend signer; also the transaction source / contract caller. */
  signer: Keypair;
}

/** A confirmed on-chain completion. */
export interface CompletionSubmission {
  transactionHash: string;
  ledger: number;
}

/**
 * Submission seam: build (via the escrow transaction builder), sign, submit
 * and confirm one completion transaction. Each call must rebuild the
 * envelope so a retry always carries a fresh sequence number.
 */
export interface CompletionSubmissionRpcClient {
  submitCompletion(input: CompletionSubmissionInput): Promise<CompletionSubmission>;
}

/**
 * Submission failure with an explicit retry decision.
 *
 * `retryable: false` failures (deterministic rejections, missing signer,
 * ambiguous outcomes) go straight to the DLQ. When the transaction may have
 * landed, `transactionHash` carries its hash for manual verification and the
 * submission must not be retried automatically.
 */
export class OnChainCompletionError extends AppError {
  public readonly retryable: boolean;
  public readonly transactionHash?: string;

  constructor(
    message: string,
    options: { retryable: boolean; transactionHash?: string; statusCode?: number },
  ) {
    super(message, options.statusCode ?? StatusCodes.BAD_GATEWAY);
    this.name = 'OnChainCompletionError';
    this.retryable = options.retryable;
    this.transactionHash = options.transactionHash;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Outcome of {@link DeliveryProofService.submitOnChainCompletion}. */
export interface OnChainCompletionResult {
  outcome: 'completed' | 'already-completed' | 'in-flight' | 'dlq';
  deliveryId: string;
  transactionHash?: string;
  ledger?: number;
  /** Submission attempts made by this call (0 when it did not submit). */
  attempts: number;
  dlqEntryId?: string;
  error?: string;
}

/** Retry tuning; defaults come from the `SOROBAN_RPC_RETRY_*` env settings. */
export interface SubmitOnChainCompletionOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Age after which a `pending` claim may be reclaimed. Default 15 minutes. */
  staleClaimMs?: number;
}

/** Injectable collaborators; production defaults wire the real services. */
export interface DeliveryProofServiceDeps {
  rpc?: CompletionSubmissionRpcClient;
  /** Reads the backend signer secret; injectable so tests avoid the env. */
  signerSecret?: () => string | undefined;
  dlq?: { addEntry(payload: unknown, errorReason: string): Promise<{ _id?: unknown }> };
  /**
   * Append the completed milestone to the activity timeline and fan it out
   * (notifications/webhook/socket). Defaults to
   * `deliveryService.emitMilestone`, imported lazily to avoid a cycle.
   */
  emitCompletedMilestone?: (
    delivery: IDelivery,
    payload: Record<string, unknown>,
  ) => Promise<unknown>;
}

/** DLQ payload for an escalated completion; also the DLQ retry contract. */
export interface DeliveryCompletionDlqPayload {
  type: 'delivery-completion';
  deliveryId: string;
  escrowReference: string;
  attempts: number;
  transactionHash?: string;
}

// ─── Constants / helpers ─────────────────────────────────────────────────────

const DEFAULT_STALE_CLAIM_MS = 15 * 60 * 1000;
const POLL_INITIAL_DELAY_MS = 500;
const POLL_MAX_DELAY_MS = 5000;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Decide whether a failed submission attempt is worth retrying.
 *
 * Explicit {@link OnChainCompletionError} decisions win. Deterministic
 * client errors (bad request, forbidden, unprocessable, not configured) are
 * not retried. Everything else — transient RPC failures (timeouts before
 * submission, socket errors, HTTP 429/5xx, `tx_bad_seq`, which a rebuilt
 * envelope fixes) and unknown errors — is retried within the bounded
 * attempt budget, then escalated to the DLQ.
 */
export function isRetryableCompletionError(error: unknown): boolean {
  if (error instanceof OnChainCompletionError) return error.retryable;
  if (error instanceof AppError) {
    return ![400, 403, 404, 409, 422, 503].includes(error.statusCode);
  }
  return true;
}

// ─── Default RPC client (builder + Soroban submission) ───────────────────────

/**
 * Production {@link CompletionSubmissionRpcClient}: builds the escrow
 * release envelope with {@link EscrowTransactionBuilder} (fresh sequence,
 * simulated fees/footprint, backend-signed), submits it, and polls until it
 * reaches a terminal state.
 */
export class SorobanCompletionRpcClient implements CompletionSubmissionRpcClient {
  private readonly builder: EscrowTransactionBuilder;
  private resolvedClient: ISorobanRpcClient | undefined;

  constructor(
    // NOTE: not `defaultSorobanRpcClient` from providers/adapters — that
    // module currently throws on import at base (missing stellarConfig
    // import), and importing it here would break the handoff endpoint.
    // The default client is also resolved lazily (see `client` below) so
    // constructing this service at module load never touches Stellar
    // config — suites that mock `config/stellar` without
    // `createSorobanRpcClient` must still be able to import the app.
    private readonly injectedClient?: ISorobanRpcClient,
    private readonly pollDelayMs: number = POLL_INITIAL_DELAY_MS,
  ) {
    this.builder = new EscrowTransactionBuilder({
      loadAccount: (address: string): Promise<Account> => this.client.getAccount(address),
      prepare: (transaction: Transaction): Promise<Transaction> =>
        this.client.prepareTransaction(transaction),
    });
  }

  private get client(): ISorobanRpcClient {
    this.resolvedClient ??= this.injectedClient ?? createSorobanRpcClient();
    return this.resolvedClient;
  }

  async submitCompletion(input: CompletionSubmissionInput): Promise<CompletionSubmission> {
    const envelope = await this.builder.buildRelease({
      callerAddress: input.signer.publicKey(),
      escrowReference: input.escrowReference,
      signer: input.signer,
    });
    const transactionHash = envelope.transaction.hash().toString('hex');

    let sent: StellarRpc.Api.SendTransactionResponse;
    try {
      sent = await this.client.sendTransaction(envelope.transaction);
    } catch (error) {
      const message = errorMessage(error).toLowerCase();
      if (message.includes('timeout') || message.includes('timed out')) {
        // The node never answered: the transaction may still have been
        // accepted. Never resubmit blindly — escalate with the hash.
        throw new OnChainCompletionError(
          `Completion submission timed out; transaction ${transactionHash} may ` +
            'have been accepted. Verify by hash before retrying.',
          { retryable: false, transactionHash, statusCode: StatusCodes.GATEWAY_TIMEOUT },
        );
      }
      if (message.includes('tx_bad_seq') || message.includes('txbadseq')) {
        // A rebuilt envelope (next attempt) carries a fresh sequence.
        throw new OnChainCompletionError('Completion submission hit tx_bad_seq.', {
          retryable: true,
        });
      }
      throw error;
    }

    if (sent.status === 'TRY_AGAIN_LATER') {
      throw new OnChainCompletionError('Soroban RPC asked to try again later.', {
        retryable: true,
      });
    }
    if (sent.status === 'ERROR') {
      const raw = JSON.stringify(sent).toLowerCase();
      if (raw.includes('tx_bad_seq') || raw.includes('txbadseq')) {
        throw new OnChainCompletionError('Completion submission hit tx_bad_seq.', {
          retryable: true,
        });
      }
      throw new OnChainCompletionError(`Completion submission was rejected with status 'ERROR'.`, {
        retryable: false,
      });
    }

    return this.pollForConfirmation(sent.hash);
  }

  private async pollForConfirmation(hash: string): Promise<CompletionSubmission> {
    const maxPolls = env.SOROBAN_RPC_MAX_RETRIES * 4;
    let delay = this.pollDelayMs;

    for (let poll = 1; poll <= maxPolls; poll += 1) {
      await sleep(delay);
      delay = Math.min(delay * 2, POLL_MAX_DELAY_MS);

      const result = await this.client.getTransaction(hash).catch((error: unknown) => {
        logger.warn(
          `[DeliveryProofService] getTransaction poll ${poll}/${maxPolls} failed: ` +
            errorMessage(error),
        );
        return null;
      });

      if (result?.status === StellarRpc.Api.GetTransactionStatus.SUCCESS) {
        return { transactionHash: hash, ledger: result.ledger };
      }
      if (result?.status === StellarRpc.Api.GetTransactionStatus.FAILED) {
        throw new OnChainCompletionError(
          `Completion transaction ${hash} failed on-chain. Result XDR: ` +
            result.resultXdr.toXDR('base64'),
          { retryable: false, transactionHash: hash },
        );
      }
      // NOT_FOUND (or a failed poll): still pending, keep polling.
    }

    throw new OnChainCompletionError(
      `Completion transaction ${hash} did not reach a terminal state within ` +
        'the polling window. Verify by hash before retrying.',
      { retryable: false, transactionHash: hash, statusCode: StatusCodes.GATEWAY_TIMEOUT },
    );
  }
}

// ─── Service ─────────────────────────────────────────────────────────────────

export class DeliveryProofService {
  private readonly rpc: CompletionSubmissionRpcClient;
  private readonly signerSecret: () => string | undefined;
  private readonly dlq: NonNullable<DeliveryProofServiceDeps['dlq']>;
  private readonly emitCompletedMilestone: NonNullable<
    DeliveryProofServiceDeps['emitCompletedMilestone']
  >;

  constructor(deps: DeliveryProofServiceDeps = {}) {
    this.rpc = deps.rpc ?? new SorobanCompletionRpcClient();
    this.signerSecret =
      deps.signerSecret ?? ((): string | undefined => env.DELIVERY_COMPLETION_SIGNER_SECRET);
    this.dlq = deps.dlq ?? dlqService;
    this.emitCompletedMilestone =
      deps.emitCompletedMilestone ??
      (async (delivery: IDelivery, payload: Record<string, unknown>): Promise<unknown> => {
        const { deliveryService } = await import('./delivery.service');
        return deliveryService.emitMilestone(
          delivery,
          {
            name: DeliveryMilestone.COMPLETED,
            fromStatus: DeliveryStatus.IN_PROGRESS,
            payload,
          },
          { type: 'system' },
        );
      });
  }

  /**
   * Submit the on-chain completion for a delivery whose handoff QR has been
   * verified, then mark it completed locally (see the policy note above).
   *
   * Never throws for submission failures: unrecoverable failures escalate to
   * the DLQ and resolve with `outcome: 'dlq'`, leaving the delivery
   * `in_progress`. Throws only for a malformed id, an unknown delivery, or
   * a delivery whose handoff was not verified / is not `in_progress`.
   */
  async submitOnChainCompletion(
    deliveryId: string,
    options: SubmitOnChainCompletionOptions = {},
  ): Promise<OnChainCompletionResult> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', StatusCodes.BAD_REQUEST);
    }

    const claimed = await this.claim(deliveryId, options.staleClaimMs ?? DEFAULT_STALE_CLAIM_MS);
    if (!claimed) {
      return this.existingOutcome(deliveryId);
    }

    const escrowReference = claimed.deliveryId?.trim() || String(claimed._id);
    let attempts = 0;
    try {
      const signer = this.loadSigner();
      await this.assertEscrowReleasable(claimed);

      const submission = await withRetry(
        async () => {
          attempts += 1;
          const result = await this.rpc.submitCompletion({
            deliveryId,
            escrowReference,
            signer,
          });
          if (!result?.transactionHash) {
            throw new OnChainCompletionError('Completion RPC returned no transaction hash.', {
              retryable: true,
            });
          }
          return result;
        },
        {
          maxAttempts: options.maxAttempts ?? env.SOROBAN_RPC_MAX_RETRIES,
          baseDelayMs: options.baseDelayMs ?? env.SOROBAN_RPC_RETRY_BASE_MS,
          maxDelayMs: options.maxDelayMs ?? env.SOROBAN_RPC_RETRY_MAX_MS,
          jitter: env.SOROBAN_RPC_RETRY_JITTER_RATIO,
          operationName: 'submitOnChainCompletion',
          isRetryable: isRetryableCompletionError,
        },
      );

      return await this.completeLocally(claimed, escrowReference, submission, attempts);
    } catch (error) {
      return this.escalateToDlq(claimed, escrowReference, attempts, error);
    }
  }

  /**
   * Atomically claim the submission for this delivery.
   *
   * Claimable when the handoff is verified, the delivery is still
   * `in_progress`, and no live claim/outcome exists: no completion record,
   * a previous DLQ escalation without a (possibly landed) transaction hash,
   * or a stale `pending` claim from a crashed process.
   */
  private async claim(deliveryId: string, staleClaimMs: number): Promise<IDelivery | null> {
    const now = new Date();
    return Delivery.findOneAndUpdate(
      {
        _id: deliveryId,
        status: DeliveryStatus.IN_PROGRESS,
        handoffTokenUsedAt: { $exists: true },
        $or: [
          { onChainCompletion: { $exists: false } },
          {
            'onChainCompletion.status': 'dlq',
            'onChainCompletion.transactionHash': { $exists: false },
          },
          {
            'onChainCompletion.status': 'pending',
            'onChainCompletion.claimedAt': { $lt: new Date(now.getTime() - staleClaimMs) },
          },
        ],
      },
      {
        $set: {
          onChainCompletion: { status: 'pending', attempts: 0, claimedAt: now },
        },
      },
      { new: true },
    ).exec();
  }

  /** Report the pre-existing claim/outcome when this call did not win the claim. */
  private async existingOutcome(deliveryId: string): Promise<OnChainCompletionResult> {
    const delivery = await Delivery.findById(deliveryId).exec();
    if (!delivery) {
      throw new AppError('Delivery not found', StatusCodes.NOT_FOUND);
    }
    const completion = delivery.onChainCompletion;
    if (delivery.status === DeliveryStatus.COMPLETED || completion?.status === 'completed') {
      return {
        outcome: 'already-completed',
        deliveryId,
        transactionHash: completion?.transactionHash,
        ledger: completion?.ledger,
        attempts: 0,
      };
    }
    if (completion?.status === 'pending') {
      return { outcome: 'in-flight', deliveryId, attempts: 0 };
    }
    if (completion?.status === 'dlq') {
      // Includes the ambiguous case (hash recorded): never auto-resubmit.
      return {
        outcome: 'dlq',
        deliveryId,
        transactionHash: completion.transactionHash,
        attempts: 0,
        dlqEntryId: completion.dlqEntryId,
        error: completion.lastError,
      };
    }
    throw new AppError(
      'On-chain completion requires a verified handoff on an in-progress delivery.',
      StatusCodes.CONFLICT,
    );
  }

  private loadSigner(): Keypair {
    const secret = this.signerSecret();
    if (!secret) {
      throw new OnChainCompletionError(
        'On-chain completion is not configured: DELIVERY_COMPLETION_SIGNER_SECRET is not set.',
        { retryable: false, statusCode: StatusCodes.SERVICE_UNAVAILABLE },
      );
    }
    try {
      return Keypair.fromSecret(secret);
    } catch {
      throw new OnChainCompletionError(
        'On-chain completion is not configured: DELIVERY_COMPLETION_SIGNER_SECRET is invalid.',
        { retryable: false, statusCode: StatusCodes.SERVICE_UNAVAILABLE },
      );
    }
  }

  /** Funds must actually be held before a release is submitted. */
  private async assertEscrowReleasable(delivery: IDelivery): Promise<void> {
    const escrow = await Escrow.findOne({ delivery: delivery._id }).exec();
    if (!escrow) {
      throw new OnChainCompletionError(
        `No escrow record for delivery ${String(delivery._id)}; cannot submit completion.`,
        { retryable: false, statusCode: StatusCodes.UNPROCESSABLE_ENTITY },
      );
    }
    if (escrow.status !== EscrowStatus.LOCKED) {
      throw new OnChainCompletionError(
        `Escrow for delivery ${String(delivery._id)} is '${escrow.status}', not locked; ` +
          'cannot submit completion.',
        { retryable: false, statusCode: StatusCodes.CONFLICT },
      );
    }
  }

  /**
   * On-chain success is the truth: settle the escrow record, mark the
   * delivery completed, then correlate the transaction in the activity
   * timeline and fire completion notifications via the milestone fan-out.
   * Timeline/notification failures are isolated inside `emitMilestone` and
   * never roll back the completion.
   */
  private async completeLocally(
    claimed: IDelivery,
    escrowReference: string,
    submission: CompletionSubmission,
    attempts: number,
  ): Promise<OnChainCompletionResult> {
    const deliveryId = String(claimed._id);

    await Escrow.findOneAndUpdate(
      { delivery: claimed._id, status: EscrowStatus.LOCKED },
      {
        $set: {
          status: EscrowStatus.RELEASED,
          lockStatus: EscrowLockStatus.RELEASED,
          releasedAt: new Date(),
          releaseTransactionHash: submission.transactionHash,
        },
        $push: {
          transactions: {
            hash: submission.transactionHash,
            type: 'release',
            ledger: submission.ledger,
            recordedAt: new Date(),
          },
        },
      },
    )
      .exec()
      .catch((error: unknown) => {
        logger.error(
          `[DeliveryProofService] Failed to settle escrow record — delivery=${deliveryId} ` +
            `tx=${submission.transactionHash}: ${errorMessage(error)}`,
        );
      });

    const updated = await Delivery.findOneAndUpdate(
      {
        _id: claimed._id,
        status: DeliveryStatus.IN_PROGRESS,
        'onChainCompletion.status': 'pending',
      },
      {
        $set: {
          status: DeliveryStatus.COMPLETED,
          onChainCompletion: {
            status: 'completed',
            transactionHash: submission.transactionHash,
            ledger: submission.ledger,
            attempts,
            claimedAt: claimed.onChainCompletion?.claimedAt,
            completedAt: new Date(),
          },
        },
      },
      { new: true },
    ).exec();

    if (!updated) {
      // A concurrent path completed it first; the on-chain result stands.
      logger.warn(
        `[DeliveryProofService] Delivery already transitioned — delivery=${deliveryId} ` +
          `tx=${submission.transactionHash}`,
      );
      return {
        outcome: 'already-completed',
        deliveryId,
        transactionHash: submission.transactionHash,
        ledger: submission.ledger,
        attempts,
      };
    }

    logger.info(
      `[DeliveryProofService] On-chain completion confirmed — delivery=${deliveryId} ` +
        `tx=${submission.transactionHash} ledger=${submission.ledger} attempts=${attempts}`,
    );

    await this.emitCompletedMilestone(updated, {
      source: 'handoff_qr',
      escrowReference,
      transactionHash: submission.transactionHash,
      ledger: submission.ledger,
      attempts,
    }).catch((error: unknown) => {
      logger.error(
        `[DeliveryProofService] Completed-milestone fan-out failed — delivery=${deliveryId}: ` +
          errorMessage(error),
      );
    });

    return {
      outcome: 'completed',
      deliveryId,
      transactionHash: submission.transactionHash,
      ledger: submission.ledger,
      attempts,
    };
  }

  /**
   * Escalate an unrecoverable (or retry-exhausted) failure to the DLQ.
   * The delivery stays `in_progress`; a DLQ retry re-runs the submission
   * (see `DlqService.retryEntry`), unless a transaction hash was recorded,
   * in which case the outcome is ambiguous and needs manual verification.
   */
  private async escalateToDlq(
    claimed: IDelivery,
    escrowReference: string,
    attempts: number,
    error: unknown,
  ): Promise<OnChainCompletionResult> {
    const deliveryId = String(claimed._id);
    const message = errorMessage(error);
    const transactionHash =
      error instanceof OnChainCompletionError ? error.transactionHash : undefined;

    const payload: DeliveryCompletionDlqPayload = {
      type: 'delivery-completion',
      deliveryId,
      escrowReference,
      attempts,
      ...(transactionHash ? { transactionHash } : {}),
    };

    let dlqEntryId: string | undefined;
    try {
      const entry = await this.dlq.addEntry(payload, message);
      dlqEntryId = entry._id ? String(entry._id) : undefined;
    } catch (dlqError) {
      logger.error(
        `[DeliveryProofService] Failed to save completion to DLQ — delivery=${deliveryId}: ` +
          errorMessage(dlqError),
      );
    }

    await Delivery.updateOne(
      { _id: claimed._id, 'onChainCompletion.status': 'pending' },
      {
        $set: {
          onChainCompletion: {
            status: 'dlq',
            attempts,
            claimedAt: claimed.onChainCompletion?.claimedAt,
            lastError: message,
            ...(transactionHash ? { transactionHash } : {}),
            ...(dlqEntryId ? { dlqEntryId } : {}),
          },
        },
      },
    )
      .exec()
      .catch((updateError: unknown) => {
        logger.error(
          `[DeliveryProofService] Failed to record DLQ state — delivery=${deliveryId}: ` +
            errorMessage(updateError),
        );
      });

    logger.error(
      `[DeliveryProofService] On-chain completion escalated to DLQ — delivery=${deliveryId} ` +
        `attempts=${attempts} dlqEntry=${dlqEntryId ?? 'none'}: ${message}`,
    );

    return { outcome: 'dlq', deliveryId, transactionHash, attempts, dlqEntryId, error: message };
  }
}

export const deliveryProofService = new DeliveryProofService();
export default deliveryProofService;
