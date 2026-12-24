/**
 * proofAttestationRpcClient.ts — concrete Soroban client for #374.
 *
 * Implements the `ProofAttestationRpcClient` seam (same shape as sibling
 * PR #532) by invoking the attestation function on the escrow contract
 * with (caller, deliveryId, photoHash), signing with
 * `POD_ATTESTATION_SIGNER_SECRET`, submitting, and polling to a terminal
 * state. The secret is never logged or persisted.
 */
import {
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc as StellarRpc,
} from '@stellar/stellar-sdk';
import { StatusCodes } from 'http-status-codes';
import env from '../config/env';
import logger from '../config/logger';
import { createSorobanRpcClient, stellarConfig } from '../config/stellar';
import AppError from '../utils/AppError';
import { sleep } from '../utils/rpcRetry';
import type { ISorobanRpcClient } from './providers/sorobanRpcClient';
import type {
  ProofAttestation,
  ProofAttestationRpcClient,
  ProofAttestationSubmission,
} from './proofOfDeliveryService';

export class SorobanProofAttestationRpcClient implements ProofAttestationRpcClient {
  private resolvedClient: ISorobanRpcClient | undefined;

  constructor(
    // Resolved lazily so construction never touches Stellar config at
    // import time (see SorobanCompletionRpcClient).
    private readonly injectedClient?: ISorobanRpcClient,
    private readonly signerSecret: () => string | undefined = () =>
      env.POD_ATTESTATION_SIGNER_SECRET,
    private readonly pollDelayMs = 500,
  ) {}

  private get client(): ISorobanRpcClient {
    this.resolvedClient ??= this.injectedClient ?? createSorobanRpcClient();
    return this.resolvedClient;
  }

  /** True when a signer + contract are configured for on-chain attestation. */
  isConfigured(): boolean {
    return Boolean(this.signerSecret() && stellarConfig.escrowContractId);
  }

  async submitAttestation(attestation: ProofAttestation): Promise<ProofAttestationSubmission> {
    const secret = this.signerSecret();
    if (!secret) {
      throw new AppError(
        'POD_ATTESTATION_SIGNER_SECRET is not configured.',
        StatusCodes.SERVICE_UNAVAILABLE,
      );
    }
    if (!stellarConfig.escrowContractId) {
      throw new AppError(
        'Escrow contract is not configured on this deployment.',
        StatusCodes.SERVICE_UNAVAILABLE,
      );
    }
    let signer: Keypair;
    try {
      signer = Keypair.fromSecret(secret);
    } catch {
      throw new AppError(
        'POD_ATTESTATION_SIGNER_SECRET is not a valid Stellar secret seed.',
        StatusCodes.SERVICE_UNAVAILABLE,
      );
    }

    const account = await this.client.getAccount(signer.publicKey());
    const transaction = new TransactionBuilder(account, {
      fee: stellarConfig.baseFee,
      networkPassphrase: stellarConfig.networkPassphrase,
    })
      .addOperation(
        new Contract(stellarConfig.escrowContractId).call(
          env.SOROBAN_POD_ATTESTATION_FUNCTION,
          new Address(signer.publicKey()).toScVal(),
          nativeToScVal(attestation.deliveryId, { type: 'string' }),
          nativeToScVal(Buffer.from(attestation.photoHash, 'hex'), { type: 'bytes' }),
        ),
      )
      .setTimeout(stellarConfig.transactionTimeoutSeconds)
      .build();
    const prepared = await this.client.prepareTransaction(transaction);
    prepared.sign(signer);

    const sent = await this.client.sendTransaction(prepared);
    if (sent.status === 'TRY_AGAIN_LATER') {
      throw new Error('Soroban RPC asked to try again later (TRY_AGAIN_LATER).');
    }
    if (sent.status === 'ERROR') {
      throw new AppError(
        "Attestation submission was rejected with status 'ERROR'.",
        StatusCodes.BAD_GATEWAY,
      );
    }
    return this.poll(sent.hash);
  }

  private async poll(hash: string): Promise<ProofAttestationSubmission> {
    const maxPolls = env.SOROBAN_RPC_MAX_RETRIES * 4;
    let delay = this.pollDelayMs;
    for (let poll = 1; poll <= maxPolls; poll += 1) {
      await sleep(delay);
      delay = Math.min(delay * 2, 5000);
      const result = await this.client.getTransaction(hash).catch((error: unknown) => {
        logger.warn(
          `[ProofAttestation] getTransaction poll ${poll}/${maxPolls} failed: ` +
            (error instanceof Error ? error.message : String(error)),
        );
        return null;
      });
      if (result?.status === StellarRpc.Api.GetTransactionStatus.SUCCESS) {
        return { transactionHash: hash, ledger: result.ledger };
      }
      if (result?.status === StellarRpc.Api.GetTransactionStatus.FAILED) {
        throw new AppError(
          `Attestation transaction ${hash} failed on-chain.`,
          StatusCodes.BAD_GATEWAY,
        );
      }
    }
    throw new AppError(
      `Attestation transaction ${hash} did not reach a terminal state; verify by hash.`,
      StatusCodes.GATEWAY_TIMEOUT,
    );
  }
}
