/**
 * Configuration for the escrow smart-contract indexer.
 *
 * ESCROW_CONTRACT_ID is the deployed Soroban contract address whose events
 * (e.g. `escrow_funded`) the indexer subscribes to. It is intentionally
 * separate from the generic Stellar/Soroban RPC config since it identifies
 * a specific contract instance rather than network connection details.
 */
import { StrKey } from '@stellar/stellar-sdk';
import env from './env';

export interface EscrowIndexerConfig {
  /** Deployed escrow contract id (Soroban "C..." address). */
  contractId: string;
  /** Event topic emitted by the contract when an escrow is funded. */
  fundedEventTopic: string;
}

function resolveEscrowIndexerConfig(): EscrowIndexerConfig {
  const contractId = env.ESCROW_CONTRACT_ID?.trim() ?? '';
  // Same rule as SOROBAN_ESCROW_CONTRACT_ID in config/stellar.ts: empty disables the indexer,
  // anything else must be a Soroban contract id.
  if (contractId && !StrKey.isValidContract(contractId)) {
    throw new Error(
      `Invalid ESCROW_CONTRACT_ID="${contractId}". ` +
        'Must be a valid Soroban contract id (56 characters, starts with "C").',
    );
  }
  return {
    contractId,
    fundedEventTopic: env.ESCROW_FUNDED_EVENT_TOPIC,
  };
}

export const escrowIndexerConfig: EscrowIndexerConfig = {
  get contractId(): string {
    return resolveEscrowIndexerConfig().contractId;
  },
  get fundedEventTopic(): string {
    return env.ESCROW_FUNDED_EVENT_TOPIC;
  },
};
