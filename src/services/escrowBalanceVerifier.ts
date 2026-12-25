/**
 * Escrow asset/balance verification against the contract balance (#349).
 *
 * Escrow verification has until now reported the locked amount from the
 * backend's own record. This reads the balance the escrow contract actually
 * holds and compares the two, so a discrepancy between off-chain bookkeeping
 * and on-chain reality is surfaced rather than silently attested to.
 *
 * It is a collaborator of `EscrowVerificationService` rather than an endpoint
 * of its own: #349 asks for `balanceMatch` *in the verification payload*, and
 * the payload is HMAC-signed, so the comparison must happen inside the signed
 * envelope to be worth anything.
 *
 * ## Three outcomes, deliberately distinct
 *
 * - `match`       — the contract holds exactly what the record claims.
 * - `mismatch`    — it does not: a money-state discrepancy needing an admin.
 * - `unavailable` — the comparison could not be made (no contract id, RPC
 *                   unreachable, entry missing or malformed). An operational
 *                   problem, never evidence of a discrepancy.
 *
 * Verification is on the read path of five endpoints, so an RPC failure must
 * degrade rather than fail the request: every read error becomes
 * `unavailable`. The read is also bounded by `ESCROW_BALANCE_CHECK_TIMEOUT_MS`
 * — an unreachable node must not hold a verification response open for the
 * RPC client's own, much longer, timeout. `ContractStateService` caches reads
 * for `SOROBAN_STATE_CACHE_TTL_MS`, so a healthy node is consulted rarely.
 *
 * A failed read also opens a short circuit breaker. Without one, an RPC
 * outage costs every verification request the full timeout, turning a
 * degraded dependency into a latency problem across all five endpoints; with
 * it, the dead node is consulted once per `ESCROW_BALANCE_CHECK_TIMEOUT_MS`
 * and everything else returns `unavailable` immediately.
 *
 * ## Comparison is exact, in stroops
 *
 * The local amount is denominated in asset units and the contract reports an
 * integer stroop balance, so the local figure is converted *up* rather than
 * the contract balance converted down — comparing in the larger unit would
 * let sub-unit drift pass as a match. The comparison runs on `bigint`, so no
 * precision is lost for balances beyond `Number.MAX_SAFE_INTEGER`.
 */

import { xdr } from '@stellar/stellar-sdk';
import env from '../config/env';
import logger from '../config/logger';
import type { EscrowBalanceMatch } from '../interfaces/escrowVerification';
import type { IEscrow, IEscrowBalanceVerification } from '../models/Escrow';
import { escrowRepository, type EscrowRepository } from '../repositories/EscrowRepository';
import { toStroops } from '../utils/stroops';
import {
  ContractStateMalformedError,
  ContractStateNotFoundError,
  ContractStateReadError,
  ContractStateService,
  contractStateService,
  createContractDataLedgerKey,
  type EscrowContractState,
} from './contractStateService';
import prometheusMetricsService from './prometheusMetricsService';

/**
 * Ledger key symbol the escrow contract stores its state under, matching the
 * convention the contract-state reader is already exercised with.
 */
export const ESCROW_STATE_KEY_SYMBOL = 'state';

/** Raised when the contract read outruns its budget. */
class BalanceReadTimeout extends Error {
  constructor(ms: number) {
    super(`Contract balance read exceeded ${ms}ms.`);
    this.name = 'BalanceReadTimeout';
  }
}

/**
 * Resolve `operation`, or reject once `ms` have passed.
 *
 * The timer is always cleared, so a slow read cannot keep the process alive
 * after the response has gone out.
 */
async function withTimeout<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new BalanceReadTimeout(ms)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The comparison result, as it appears inside the verification payload. */
export interface EscrowBalanceCheck {
  balanceMatch: EscrowBalanceMatch;
  onChainBalance: string | null;
  localBalance: string | null;
  balanceReason: string | null;
}

/** Normalise the contract's scalar balance (number or digit string) to stroops. */
function toBigIntBalance(value: EscrowContractState['balance']): bigint | null {
  try {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
    }
    return /^\d+$/.test(value) ? BigInt(value) : null;
  } catch {
    return null;
  }
}

/** Map a contract-state failure onto an `unavailable` reason an operator can act on. */
function describeReadFailure(error: unknown): string {
  if (error instanceof ContractStateNotFoundError) {
    return 'Contract state entry not found for this escrow.';
  }
  if (error instanceof ContractStateMalformedError) {
    return `Contract state could not be parsed: ${error.message}`;
  }
  if (error instanceof ContractStateReadError) {
    return `Contract state could not be read: ${error.message}`;
  }
  if (error instanceof BalanceReadTimeout) {
    return error.message;
  }
  return error instanceof Error ? error.message : 'Unknown contract state failure.';
}

export class EscrowBalanceVerifier {
  /** When the breaker is open, and why. Cleared by the next successful read. */
  private breakerOpenUntil = 0;
  private breakerReason: string | null = null;

  constructor(
    private readonly stateService: ContractStateService = contractStateService,
    private readonly repository: EscrowRepository = escrowRepository,
    private readonly timeoutMs: number = env.ESCROW_BALANCE_CHECK_TIMEOUT_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Compare the escrow's locked amount with the contract balance.
   *
   * Never throws: verification is on a read path serving five endpoints, so
   * any failure degrades to `unavailable` rather than failing the request.
   * The outcome is recorded on the escrow whatever it is, so the admin review
   * surface can tell "checked and healthy" from "never checked".
   */
  async check(escrow: IEscrow, assetCode: string): Promise<EscrowBalanceCheck> {
    const result = await this.compare(escrow, assetCode);

    try {
      const verification: IEscrowBalanceVerification = {
        state: result.balanceMatch,
        checkedAt: new Date(),
        localAmount: escrow.amount,
        localBalance: result.localBalance,
        onChainBalance: result.onChainBalance,
        assetCode,
        reason: result.balanceReason,
      };
      await this.repository.recordBalanceVerification(String(escrow._id), verification);
    } catch (error) {
      // Recording is best-effort: losing the audit note must not cost the
      // caller their verification response.
      logger.warn(
        `[EscrowBalanceVerifier] Could not record outcome for escrow ${String(escrow._id)}: ` +
          `${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }

    if (result.balanceMatch === 'mismatch') {
      prometheusMetricsService.recordEscrowBalanceMismatch(assetCode);
      logger.warn(
        `[EscrowBalanceVerifier] Balance mismatch — escrow=${String(escrow._id)} ` +
          `contract=${escrow.contractId ?? 'none'} asset=${assetCode} ` +
          `local=${result.localBalance ?? 'n/a'} onChain=${result.onChainBalance ?? 'n/a'}`,
      );
    }

    return result;
  }

  private async compare(escrow: IEscrow, assetCode: string): Promise<EscrowBalanceCheck> {
    const contractId = escrow.contractId?.trim();
    if (!contractId) {
      return {
        balanceMatch: 'unavailable',
        onChainBalance: null,
        localBalance: null,
        balanceReason: 'Escrow has no contract id on record, so no balance can be read.',
      };
    }

    let localBalance: bigint;
    try {
      localBalance = toStroops(escrow.amount);
    } catch (error) {
      return {
        balanceMatch: 'unavailable',
        onChainBalance: null,
        localBalance: null,
        balanceReason: `Locked amount could not be converted to stroops: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      };
    }

    if (this.now() < this.breakerOpenUntil) {
      return {
        balanceMatch: 'unavailable',
        onChainBalance: null,
        localBalance: localBalance.toString(),
        balanceReason: this.breakerReason ?? 'Contract reads are temporarily unavailable.',
      };
    }

    let contractState: EscrowContractState;
    try {
      const key = createContractDataLedgerKey(
        contractId,
        xdr.ScVal.scvSymbol(ESCROW_STATE_KEY_SYMBOL),
      );
      contractState = await withTimeout(this.stateService.getEscrowState(key), this.timeoutMs);
      this.breakerOpenUntil = 0;
      this.breakerReason = null;
    } catch (error) {
      const reason = describeReadFailure(error);
      // A missing entry is about this one escrow, not the node's health, so
      // it must not stop every other escrow being checked.
      if (!(error instanceof ContractStateNotFoundError)) {
        this.breakerOpenUntil = this.now() + this.timeoutMs;
        this.breakerReason = reason;
      }
      return {
        balanceMatch: 'unavailable',
        onChainBalance: null,
        localBalance: localBalance.toString(),
        balanceReason: reason,
      };
    }

    const onChain = toBigIntBalance(contractState.balance);
    if (onChain === null) {
      return {
        balanceMatch: 'unavailable',
        onChainBalance: null,
        localBalance: localBalance.toString(),
        balanceReason: 'Contract reported a balance that is not a non-negative integer.',
      };
    }

    const matches = onChain === localBalance;
    return {
      balanceMatch: matches ? 'match' : 'mismatch',
      onChainBalance: onChain.toString(),
      localBalance: localBalance.toString(),
      balanceReason: matches
        ? null
        : `Contract holds ${onChain.toString()} stroops but ${localBalance.toString()} ` +
          `is locked on record for ${assetCode}.`,
    };
  }
}

export const escrowBalanceVerifier = new EscrowBalanceVerifier();
