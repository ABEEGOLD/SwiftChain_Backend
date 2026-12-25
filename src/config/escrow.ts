/**
 * Configuration for the escrow smart-contract indexer.
 *
 * ESCROW_CONTRACT_ID is the deployed Soroban contract address whose events
 * (e.g. `escrow_funded`) the indexer subscribes to. It is intentionally
 * separate from the generic Stellar/Soroban RPC config since it identifies
 * a specific contract instance rather than network connection details.
 */
import env, { StellarNetwork } from './env';

export interface EscrowIndexerConfig {
  /** Deployed escrow contract id (Soroban "C..." address). */
  contractId: string;
  /** Event topic emitted by the contract when an escrow is funded. */
  fundedEventTopic: string;
}

// The legacy unqualified address belongs only to the startup network.
const addresses: Partial<Record<StellarNetwork, string>> = Object.keys(
  env.ESCROW_CONTRACT_IDS ?? {},
).length
  ? env.ESCROW_CONTRACT_IDS
  : { [env.STELLAR_NETWORK]: env.ESCROW_CONTRACT_ID };

export function resolveEscrowIndexerConfig(network = env.STELLAR_NETWORK): EscrowIndexerConfig {
  return {
    contractId: addresses[network] ?? '',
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
