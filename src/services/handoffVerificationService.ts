import { xdr } from '@stellar/stellar-sdk';
import { createContractDataLedgerKey, contractStateService } from './contractStateService';
import { verifyHandoffQrToken, type VerifiedHandoffToken } from '../utils/qrToken';

export type HandoffVerificationOutcome = 'verified' | 'mismatch' | 'invalid';

export interface HandoffVerificationResult {
  outcome: HandoffVerificationOutcome;
  /** Stable machine-readable reason; absent when the scan is verified. */
  reason?: string;
  deliveryId?: string;
  contractAddress?: string;
  network?: string;
  tokenVersion?: 1 | 2;
  /** True when the on-chain delivery state was read and compared. */
  contractChecked: boolean;
}

export interface ContractDeliveryState {
  status: string;
}

/** Reads the delivery record from the Soroban contract that issued the token. */
export interface DeliveryStateReader {
  read(
    deliveryId: string,
    contractAddress: string,
    network: string,
  ): Promise<ContractDeliveryState | null>;
}

/** Statuses in which a handoff can no longer be completed on chain. */
const CLOSED_DELIVERY_STATES = new Set([
  'completed',
  'delivered',
  'cancelled',
  'canceled',
  'refunded',
  'settled',
]);

export const defaultDeliveryStateReader: DeliveryStateReader = {
  async read(deliveryId, contractAddress) {
    const key = createContractDataLedgerKey(contractAddress, xdr.ScVal.scvString(deliveryId));
    const state = await contractStateService.getDeliveryState(key);
    return { status: state.status };
  },
};

export interface VerifyHandoffScanInput {
  token: string;
  /** Delivery id from the scanned route, e.g. `/api/v1/deliveries/:id/handoff/verify`. */
  deliveryId: string;
  reader?: DeliveryStateReader;
  now?: number;
}

function invalid(reason: string, extra: Partial<HandoffVerificationResult> = {}): HandoffVerificationResult {
  return { outcome: 'invalid', reason, contractChecked: false, ...extra };
}

function mismatch(reason: string, extra: Partial<HandoffVerificationResult> = {}): HandoffVerificationResult {
  return { outcome: 'mismatch', reason, contractChecked: true, ...extra };
}

/**
 * Verify a scanned handoff token against the contract state before any delivery
 * transition is allowed.
 *
 * A scan is only `verified` when the token verifies AND the on-chain delivery
 * exists and is still open. Token problems are `invalid`; a token that verifies
 * but contradicts contract state is `mismatch`. Every failed outcome carries a
 * stable `reason` so callers can return a structured error.
 */
export async function verifyHandoffScan(
  input: VerifyHandoffScanInput,
): Promise<HandoffVerificationResult> {
  let decoded: VerifiedHandoffToken;
  try {
    decoded = verifyHandoffQrToken(input.token);
  } catch (error) {
    const reason =
      error instanceof Error && error.message.includes('expired') ? 'token_expired' : 'token_invalid';
    return invalid(reason);
  }

  if (decoded.deliveryId !== input.deliveryId) {
    return invalid('token_delivery_mismatch', {
      deliveryId: decoded.deliveryId,
      tokenVersion: decoded.version,
    });
  }

  if (decoded.version === 1) {
    // v1 tokens remain verifiable for backward compatibility, but they carry no
    // contract context, so no on-chain state can be cross-checked.
    return {
      outcome: 'verified',
      reason: 'legacy_token_without_contract_context',
      deliveryId: decoded.deliveryId,
      tokenVersion: 1,
      contractChecked: false,
    };
  }

  const reader = input.reader ?? defaultDeliveryStateReader;
  let state: ContractDeliveryState | null;
  try {
    state = await reader.read(decoded.deliveryId, decoded.contractAddress, decoded.network);
  } catch {
    return mismatch('contract_state_unavailable', {
      deliveryId: decoded.deliveryId,
      contractAddress: decoded.contractAddress,
      network: decoded.network,
      tokenVersion: 2,
    });
  }

  const context = {
    deliveryId: decoded.deliveryId,
    contractAddress: decoded.contractAddress,
    network: decoded.network,
    tokenVersion: 2 as const,
  };

  if (!state) {
    return mismatch('delivery_not_found_on_chain', context);
  }

  const onChainStatus = state.status.trim().toLowerCase();
  if (CLOSED_DELIVERY_STATES.has(onChainStatus)) {
    return mismatch('delivery_already_closed', context);
  }

  return {
    outcome: 'verified',
    ...context,
    contractChecked: true,
  };
}

export default verifyHandoffScan;
