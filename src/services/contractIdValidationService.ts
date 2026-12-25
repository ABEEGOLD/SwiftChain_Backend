import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import httpStatus from 'http-status-codes';
import { sorobanRpcClient, stellarConfig } from '../config/stellar';
import type { ISorobanRpcClient } from './providers/sorobanRpcClient';
import { AppError } from '../utils/AppError';
import logger from '../config/logger';

/** Length of a Soroban contract address in its StrKey form. */
export const CONTRACT_ID_LENGTH = 56;

/**
 * Format check for a Soroban contract id: a 56-character StrKey contract address, which starts
 * with "C". Account ids ("G...") and muxed ids ("M...") are not contracts.
 *
 * Returns a reason when the id is malformed, or null when it is well formed.
 */
export function contractIdFormatError(contractId: unknown): string | null {
  if (typeof contractId !== 'string' || contractId.trim().length === 0) {
    return 'contractId is required.';
  }
  const id = contractId.trim();
  if (!id.startsWith('C')) {
    return id.startsWith('G')
      ? 'contractId is an account id ("G..."), not a Soroban contract id ("C...").'
      : 'contractId must be a Soroban contract id starting with "C".';
  }
  if (id.length !== CONTRACT_ID_LENGTH) {
    return `contractId must be ${CONTRACT_ID_LENGTH} characters long (got ${id.length}).`;
  }
  if (!StrKey.isValidContract(id)) {
    return 'contractId is not a valid Soroban contract id (bad checksum or encoding).';
  }
  return null;
}

/** The ledger key of a contract's instance entry, which exists exactly when it is deployed. */
export function contractInstanceLedgerKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

/** Throws a 400 when the contract id is malformed. */
export function assertContractIdFormat(contractId: unknown, field = 'contractId'): string {
  const reason = contractIdFormatError(contractId);
  if (reason) {
    throw new AppError(reason.replace(/^contractId/, field), httpStatus.BAD_REQUEST);
  }
  return (contractId as string).trim();
}

/**
 * Checks that a contract id belongs to the network this server is configured for.
 *
 * A Soroban contract id carries no network prefix: the same "C..." form is used on mainnet,
 * testnet and standalone, so the network cannot be read from the id. What can be checked is
 * whether the contract instance exists on the configured network. A contract deployed on another
 * network (for example a testnet contract referenced on mainnet) has no instance here, and is
 * rejected with a 400 before anything is stored against it.
 *
 * A contract found on the network is remembered for the life of the process, since an instance
 * does not move between networks.
 */
export class ContractIdValidationService {
  private readonly known = new Set<string>();

  constructor(
    private readonly client: Pick<ISorobanRpcClient, 'getLedgerEntries'> = sorobanRpcClient,
    private readonly network: string = stellarConfig.network,
  ) {}

  /** Validates the format, then that the contract exists on the configured network. */
  async assertOnConfiguredNetwork(contractId: unknown, field = 'contractId'): Promise<string> {
    const id = assertContractIdFormat(contractId, field);
    if (this.known.has(id)) return id;

    if (!this.client.getLedgerEntries) {
      throw new AppError(
        'Cannot verify the contract network: the Soroban RPC client does not support ledger lookups.',
        httpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const key = contractInstanceLedgerKey(id);
    let found: boolean;
    try {
      const response = await this.client.getLedgerEntries(key);
      found = response.entries.length > 0;
    } catch (err) {
      // An unreachable RPC says nothing about the contract: do not reject it as cross-network.
      const message = err instanceof Error ? err.message : String(err);
      logger.error(
        `[ContractIdValidation] Lookup of contract ${id} on ${this.network} failed: ${message}`,
      );
      throw new AppError(
        `Cannot verify that ${field} is deployed on ${this.network} right now. Try again shortly.`,
        httpStatus.SERVICE_UNAVAILABLE,
      );
    }

    if (!found) {
      throw new AppError(
        `${field} ${id} is not deployed on ${this.network}. ` +
          'It may belong to a different Stellar network (for example testnet instead of mainnet).',
        httpStatus.BAD_REQUEST,
      );
    }
    this.known.add(id);
    return id;
  }
}

export const contractIdValidationService = new ContractIdValidationService();
export default contractIdValidationService;
