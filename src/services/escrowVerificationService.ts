/**
 * escrowVerificationService.ts
 *
 * Verifies that the amount stored for an escrow in MongoDB matches the
 * on-chain balance held by the escrow contract for the escrow's asset.
 *
 * Asset handling
 * --------------
 * Escrows can be funded in two asset forms:
 *   - native XLM (code `XLM`, no issuer), held by the native Stellar Asset
 *     Contract (SAC) on the configured network;
 *   - issued assets (code + issuer), held by the issued asset's SAC.
 *
 * The escrow asset type is resolved from the stored escrow record
 * (`assetCode` / `asset` + `assetIssuer`) and the backend's supported asset
 * configuration (`USDC_ASSET_ISSUER`, `NATIVE_TOKEN_CODE` /
 * `NATIVE_TOKEN_ISSUER`). Unknown or incomplete asset metadata is returned as
 * an unverified result instead of being guessed.
 *
 * Precision
 * ---------
 * All Stellar/Soroban token amounts use 7 decimal places (1 display unit =
 * 10^7 stroops). On-chain balances are read as integer stroops and converted
 * to fixed 7-decimal display strings with BigInt arithmetic, so no
 * floating-point rounding drift is introduced. Every verification payload
 * includes an explicit `display` field in display units.
 */

import { Address, Asset, StrKey, scValToNative, xdr } from '@stellar/stellar-sdk';
import { StatusCodes } from 'http-status-codes';
import { stellarConfig } from '../config/stellar';
import logger from '../config/logger';
import type { EscrowStatus, IEscrow } from '../models/Escrow';
import { EscrowRepository, escrowRepository } from '../repositories/EscrowRepository';
import AppError from '../utils/AppError';
import { STELLAR_DECIMALS, fromStroops, toStroops } from '../utils/stroops';
import { validateAsset } from './currencyService';
import {
  ContractStateNotFoundError,
  ContractStateReadError,
  ContractStateService,
  createContractDataLedgerKey,
} from './contractStateService';
import type { ISorobanRpcClient } from './providers/sorobanRpcClient';
import { defaultSorobanRpcClient } from './providers/adapters';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Display precision used by every Stellar/Soroban asset supported here. */
export const ESCROW_ASSET_DECIMALS = STELLAR_DECIMALS;

const STROOPS_PER_UNIT = 10n ** BigInt(ESCROW_ASSET_DECIMALS);
const ASSET_CODE_PATTERN = /^[A-Z0-9]{1,12}$/;
const NON_NEGATIVE_INTEGER_PATTERN = /^\d+$/;
const SIGNED_INTEGER_PATTERN = /^-?\d+$/;
const DISPLAY_AMOUNT_PATTERN = /^(-?)(\d+)(?:\.(\d{1,7}))?$/;

// ─── Types ────────────────────────────────────────────────────────────────────

/** Classification of the escrow's funding asset. */
export type EscrowAssetType = 'native' | 'issued' | 'unknown';

/** Why an escrow asset could not be classified as a supported asset. */
export type EscrowAssetIssueReason =
  | 'MALFORMED_ASSET'
  | 'MISSING_ISSUER'
  | 'UNEXPECTED_ISSUER'
  | 'INVALID_ISSUER'
  | 'UNKNOWN_ASSET';

/** Reason a verification did not match the stored escrow amount. */
export type EscrowVerificationReason = EscrowAssetIssueReason | 'BALANCE_MISMATCH';

/** Asset identity resolved from stored escrow metadata and backend config. */
export interface ResolvedEscrowAsset {
  type: EscrowAssetType;
  code: string;
  issuer?: string;
  /** True only when the asset can be verified against an on-chain balance. */
  supported: boolean;
  /** Stellar Asset Contract id holding the asset balance on the configured network. */
  sacContractId?: string;
  reason?: EscrowAssetIssueReason;
}

/** Stored escrow amount in both raw and display representations. */
export interface StoredEscrowAmount {
  /** Amount stored on the escrow document, in display asset units. */
  amount: number;
  /** Amount converted to integer stroops (decimal string). */
  stroops: string;
  /** Fixed 7-decimal display string, e.g. `"125.5000000"`. */
  display: string;
}

/** On-chain balance or mismatch difference in raw and display values. */
export interface EscrowBalanceView {
  /** Integer stroops (signed decimal string for differences). */
  stroops: string;
  /** Fixed 7-decimal display string. */
  display: string;
}

/** Result of verifying one escrow against its on-chain contract balance. */
export interface EscrowVerificationResult {
  escrowId: string;
  contractId: string;
  deliveryId: string;
  escrowStatus: EscrowStatus;
  asset: ResolvedEscrowAsset;
  verified: boolean;
  reason?: EscrowVerificationReason;
  stored: StoredEscrowAmount;
  onChain: EscrowBalanceView | null;
  difference: EscrowBalanceView | null;
  /** Normalized stored amount with asset label, e.g. `"125.5000000 XLM"`. */
  display: string;
  checkedAt: string;
}

/** Input needed to resolve an escrow asset from stored data. */
export interface EscrowAssetInput {
  code?: string | null;
  issuer?: string | null;
}

/** Reads the escrow contract's on-chain balance for one asset (in stroops). */
export interface EscrowBalanceReader {
  readBalance(input: { escrowContractId: string; asset: ResolvedEscrowAsset }): Promise<bigint>;
}

export interface EscrowVerificationServiceDependencies {
  escrowRepository?: EscrowRepository;
  balanceReader?: EscrowBalanceReader;
}

// ─── Conversion helpers ───────────────────────────────────────────────────────

/**
 * Convert a stored decimal asset amount to stroops.
 *
 * Stored escrow amounts are denominated in display units (e.g. `125.5` XLM or
 * USDC), so they are multiplied by 10^7 through the fixed-point string path in
 * `toStroops` to avoid floating-point drift. Zero is allowed for empty escrows.
 */
export function amountToStroops(amount: number): bigint {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    throw new AppError(
      'Escrow amount must be a finite non-negative number',
      StatusCodes.UNPROCESSABLE_ENTITY,
    );
  }
  if (amount === 0) return 0n;
  try {
    return toStroops(amount);
  } catch (error) {
    throw new AppError(
      `Escrow amount cannot be converted to stroops: ${
        error instanceof Error ? error.message : String(error)
      }`,
      StatusCodes.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * Convert integer stroops to a fixed 7-decimal display string.
 *
 * Accepts a bigint or a signed integer string so values above
 * `Number.MAX_SAFE_INTEGER` keep full precision. Signed input is supported for
 * mismatch differences.
 */
export function stroopsToDisplay(stroops: bigint | string): string {
  let value: bigint;
  if (typeof stroops === 'bigint') {
    value = stroops;
  } else if (typeof stroops === 'string' && SIGNED_INTEGER_PATTERN.test(stroops.trim())) {
    value = BigInt(stroops.trim());
  } else {
    throw new AppError('Stroop amount must be an integer', StatusCodes.BAD_REQUEST);
  }
  return fromStroops(value);
}

/**
 * Convert a fixed 7-decimal display amount to stroops.
 *
 * Accepts strings with up to 7 fractional digits; more precision is rejected
 * rather than silently rounded.
 */
export function displayToStroops(display: string): bigint {
  const trimmed = typeof display === 'string' ? display.trim() : '';
  const match = DISPLAY_AMOUNT_PATTERN.exec(trimmed);
  if (!match) {
    throw new AppError(
      'Display amount must be a decimal number with at most 7 fractional digits',
      StatusCodes.BAD_REQUEST,
    );
  }
  const [, sign, whole, fraction = ''] = match;
  const stroops =
    BigInt(whole) * STROOPS_PER_UNIT + BigInt(fraction.padEnd(ESCROW_ASSET_DECIMALS, '0'));
  return sign === '-' ? -stroops : stroops;
}

/** Display label for an asset: `XLM`, `USDC:GISSUER...`, or the raw code. */
export function formatAssetLabel(
  asset: Pick<ResolvedEscrowAsset, 'type' | 'code' | 'issuer'>,
): string {
  if (asset.type === 'native') return 'XLM';
  if (asset.code && asset.issuer) return `${asset.code}:${asset.issuer}`;
  return asset.code || 'UNKNOWN';
}

/** Format an amount in stroops as `"<7-decimal amount> <asset label>"`. */
export function formatDisplayAmount(
  stroops: bigint | string,
  asset: Pick<ResolvedEscrowAsset, 'type' | 'code' | 'issuer'>,
): string {
  return `${stroopsToDisplay(stroops)} ${formatAssetLabel(asset)}`;
}

/** Display precision for a resolved asset. Unknown assets have no precision. */
export function assetDisplayDecimals(asset: Pick<ResolvedEscrowAsset, 'type'>): number {
  if (asset.type === 'unknown') {
    throw new AppError('Cannot convert an unknown escrow asset', StatusCodes.UNPROCESSABLE_ENTITY);
  }
  return ESCROW_ASSET_DECIMALS;
}

/** Per-asset helper: convert a display amount for a resolved known asset to stroops. */
export function assetAmountToStroops(asset: ResolvedEscrowAsset, amount: number): bigint {
  assetDisplayDecimals(asset);
  return amountToStroops(amount);
}

/** Per-asset helper: convert stroops for a resolved known asset to display units. */
export function assetStroopsToDisplay(
  asset: ResolvedEscrowAsset,
  stroops: bigint | string,
): string {
  assetDisplayDecimals(asset);
  return stroopsToDisplay(stroops);
}

// ─── Asset resolution ─────────────────────────────────────────────────────────

/**
 * Resolve stored escrow asset metadata into a native/issued/unknown asset.
 *
 * Edge cases:
 *   - XLM with an issuer -> unknown (`UNEXPECTED_ISSUER`).
 *   - Non-XLM code without an issuer -> unknown (`MISSING_ISSUER`).
 *   - Issuer is not a valid Stellar account -> unknown (`INVALID_ISSUER`).
 *   - Issuer does not match a supported configured asset -> unknown
 *     (`UNKNOWN_ASSET`).
 *
 * Supported assets receive their Stellar Asset Contract id for the configured
 * network so the correct contract balance can be read.
 */
export function resolveEscrowAsset(
  input: EscrowAssetInput,
  options: { networkPassphrase?: string } = {},
): ResolvedEscrowAsset {
  const networkPassphrase = options.networkPassphrase ?? stellarConfig.networkPassphrase;
  const code = typeof input.code === 'string' ? input.code.trim().toUpperCase() : '';
  const issuer =
    typeof input.issuer === 'string' && input.issuer.trim().length > 0
      ? input.issuer.trim()
      : undefined;

  if (!ASSET_CODE_PATTERN.test(code)) {
    return {
      type: 'unknown',
      code,
      ...(issuer ? { issuer } : {}),
      supported: false,
      reason: 'MALFORMED_ASSET',
    };
  }

  if (code === 'XLM') {
    if (issuer) {
      return {
        type: 'unknown',
        code,
        issuer,
        supported: false,
        reason: 'UNEXPECTED_ISSUER',
      };
    }
    return {
      type: 'native',
      code: 'XLM',
      supported: true,
      sacContractId: Asset.native().contractId(networkPassphrase),
    };
  }

  if (!issuer) {
    return {
      type: 'unknown',
      code,
      supported: false,
      reason: 'MISSING_ISSUER',
    };
  }

  if (!StrKey.isValidEd25519PublicKey(issuer)) {
    return {
      type: 'unknown',
      code,
      issuer,
      supported: false,
      reason: 'INVALID_ISSUER',
    };
  }

  try {
    validateAsset({ code, issuer });
  } catch {
    return {
      type: 'unknown',
      code,
      issuer,
      supported: false,
      reason: 'UNKNOWN_ASSET',
    };
  }

  return {
    type: 'issued',
    code,
    issuer,
    supported: true,
    sacContractId: new Asset(code, issuer).contractId(networkPassphrase),
  };
}

// ─── On-chain balance reader ──────────────────────────────────────────────────

/**
 * Build the Stellar Asset Contract `DataKey::Balance(Address)` ledger key.
 *
 * The SAC stores per-holder balances under a vector `[Symbol("Balance"),
 * Address(holder)]`, which is the same representation for native XLM and
 * issued assets; only the asset's contract id differs.
 */
function balanceDataKey(holder: string): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), new Address(holder).toScVal()]);
}

/** Parse a Soroban integer balance value into stroops without precision loss. */
function parseOnChainStroops(value: unknown): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new AppError('On-chain balance cannot be negative', StatusCodes.BAD_GATEWAY);
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new AppError(
        'On-chain balance has an unsupported numeric representation',
        StatusCodes.BAD_GATEWAY,
      );
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (NON_NEGATIVE_INTEGER_PATTERN.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  throw new AppError('On-chain balance has an unsupported representation', StatusCodes.BAD_GATEWAY);
}

/**
 * Default balance reader backed by Soroban RPC ledger entries.
 *
 * For native XLM the balance is read from the native SAC; for an issued asset
 * it is read from that asset's SAC. Both return integer stroops. A missing
 * ledger entry means the holder has never held the asset, so the balance is 0.
 */
export class SorobanEscrowBalanceReader implements EscrowBalanceReader {
  private readonly stateService: ContractStateService;

  constructor(client: ISorobanRpcClient = defaultSorobanRpcClient) {
    this.stateService = new ContractStateService(client, 0);
  }

  async readBalance(input: {
    escrowContractId: string;
    asset: ResolvedEscrowAsset;
  }): Promise<bigint> {
    const { escrowContractId, asset } = input;

    if (!asset.sacContractId) {
      throw new AppError(
        `No Stellar Asset Contract id is available for ${asset.code || 'unknown asset'}`,
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
    if (!StrKey.isValidContract(escrowContractId)) {
      throw new AppError(
        'Escrow contract id must be a valid Soroban contract address',
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }

    let ledgerKey: xdr.LedgerKey;
    try {
      ledgerKey = createContractDataLedgerKey(
        asset.sacContractId,
        balanceDataKey(escrowContractId),
      );
    } catch (error) {
      throw new AppError(
        `Unable to build the balance ledger key for ${asset.code}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }

    let entry;
    try {
      entry = await this.stateService.getLedgerEntry(ledgerKey);
    } catch (error) {
      if (error instanceof ContractStateNotFoundError) {
        return 0n;
      }
      if (error instanceof ContractStateReadError) {
        throw new AppError(
          `Unable to read on-chain ${asset.code} balance: ${error.message}`,
          StatusCodes.BAD_GATEWAY,
        );
      }
      throw error;
    }

    try {
      const contractData = entry.contractData();
      return parseOnChainStroops(scValToNative(contractData.val()));
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        `On-chain ${asset.code} balance could not be decoded`,
        StatusCodes.BAD_GATEWAY,
      );
    }
  }
}

// ─── Service ──────────────────────────────────────────────────────────────────

/**
 * Escrow verification service.
 *
 * Data is loaded through the escrow repository (MongoDB), and the on-chain
 * balance is read through the injected {@link EscrowBalanceReader}. The
 * default reader talks to Soroban RPC; tests can supply a deterministic
 * reader without touching the network.
 */
export class EscrowVerificationService {
  private readonly escrowRepository: EscrowRepository;
  private readonly balanceReader: EscrowBalanceReader;

  constructor(dependencies: EscrowVerificationServiceDependencies = {}) {
    this.escrowRepository = dependencies.escrowRepository ?? escrowRepository;
    this.balanceReader = dependencies.balanceReader ?? new SorobanEscrowBalanceReader();
  }

  /**
   * Verify an escrow by its Soroban contract id.
   *
   * Loads the stored escrow from MongoDB, resolves its asset, reads the
   * matching on-chain balance and returns a typed verification payload with
   * explicit display values.
   */
  async verifyByContractId(contractId: string): Promise<EscrowVerificationResult> {
    const trimmed = typeof contractId === 'string' ? contractId.trim() : '';
    if (!trimmed) {
      throw new AppError('contractId is required', StatusCodes.BAD_REQUEST);
    }

    const escrow = await this.escrowRepository.findByContractId(trimmed);
    if (!escrow) {
      throw new AppError('Escrow not found for contract', StatusCodes.NOT_FOUND);
    }

    return this.verifyEscrow(escrow);
  }

  /** Verify a loaded escrow document against its on-chain balance. */
  async verifyEscrow(escrow: IEscrow): Promise<EscrowVerificationResult> {
    const asset = resolveEscrowAsset({
      code: escrow.assetCode ?? escrow.asset ?? null,
      issuer: escrow.assetIssuer ?? null,
    });

    const storedStroops = amountToStroops(escrow.amount);
    const storedDisplay = formatDisplayAmount(storedStroops, asset);
    const stored: StoredEscrowAmount = {
      amount: escrow.amount,
      stroops: storedStroops.toString(),
      display: stroopsToDisplay(storedStroops),
    };
    const checkedAt = new Date().toISOString();
    const escrowId = String(escrow._id);
    const storedContractId = escrow.contractId ?? '';
    const deliveryId = String(escrow.delivery);

    if (!asset.supported || asset.type === 'unknown') {
      const reason = asset.reason ?? 'UNKNOWN_ASSET';
      logger.warn(
        `[EscrowVerification] Unverified escrow=${escrowId} contract=${storedContractId} ` +
          `asset=${formatAssetLabel(asset)} reason=${reason}`,
      );
      return {
        escrowId,
        contractId: storedContractId,
        deliveryId,
        escrowStatus: escrow.status,
        asset,
        verified: false,
        reason,
        stored,
        onChain: null,
        difference: null,
        display: storedDisplay,
        checkedAt,
      };
    }

    if (!storedContractId || !StrKey.isValidContract(storedContractId)) {
      throw new AppError(
        'Escrow has no valid Soroban contract id for verification',
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }

    const onChainStroops = await this.balanceReader.readBalance({
      escrowContractId: storedContractId,
      asset,
    });
    const differenceStroops = storedStroops - onChainStroops;
    const verified = differenceStroops === 0n;

    const result: EscrowVerificationResult = {
      escrowId,
      contractId: storedContractId,
      deliveryId,
      escrowStatus: escrow.status,
      asset,
      verified,
      ...(verified ? {} : { reason: 'BALANCE_MISMATCH' as const }),
      stored,
      onChain: {
        stroops: onChainStroops.toString(),
        display: stroopsToDisplay(onChainStroops),
      },
      difference: {
        stroops: differenceStroops.toString(),
        display: stroopsToDisplay(differenceStroops),
      },
      display: storedDisplay,
      checkedAt,
    };

    logger.info(
      `[EscrowVerification] Verified escrow=${escrowId} contract=${storedContractId} ` +
        `asset=${formatAssetLabel(asset)} stored=${storedDisplay} ` +
        `onChain=${result.onChain?.display} verified=${verified}`,
    );

    return result;
import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import { EscrowStatus } from '../models/Escrow';
import type { IEscrow } from '../models/Escrow';
import {
  EscrowVerificationResponse,
  serializeEscrowVerificationResponse,
  ESCROW_VERIFICATION_RESPONSE_VERSION,
} from '../interfaces/escrowVerification';
import { escrowRepository, EscrowRepository } from '../repositories/EscrowRepository';
import { deliveryRepository, DeliveryRepository } from '../repositories/DeliveryRepository';
import type { IDelivery } from '../models/Delivery';
import type { ISorobanRpcClient } from './providers/sorobanRpcClient';
import { defaultSorobanRpcClient } from './providers/adapters';
import env from '../config/env';
import logger from '../config/logger';
import { AppError } from '../utils/AppError';

/** Version of the verification proof DTO returned to API consumers. */
export const ESCROW_VERIFICATION_DTO_VERSION = '1.0';

/** Prefix for the Redis proof cache key; bump with the DTO version. */
export const ESCROW_VERIFICATION_CACHE_PREFIX = 'escrow:verification:v1';

export type EscrowVerificationStatus = 'verified' | 'unverified';

/** Per-transaction proof derived from a correlated EventLog entry. */
export interface EscrowTransactionProofDTO {
  transactionHash: string;
  /** Escrow transaction kind (fund/release/refund) when known. */
  type: string;
  /** EventLog event family (e.g. `escrow`). */
  eventType: string;
  ledgerSequence: number | null;
  confirmedAt: string | null;
  eventLogId: string;
}

/** Versioned on-chain proof payload for an escrow. */
export interface EscrowVerificationProofDTO {
  schemaVersion: string;
  dtoVersion: string;
  escrowId: string;
  deliveryId: string;
  contractId: string | null;
  status: EscrowStatus;
  verified: boolean;
  verificationStatus: EscrowVerificationStatus;
  ledgerSequence: number | null;
  transactionHash: string | null;
  transactionHashes: string[];
  confirmedAt: string | null;
  confirmationCount: number;
  transactions: EscrowTransactionProofDTO[];
  cached: boolean;
}

interface VerificationCacheClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttlSeconds: number): Promise<unknown>;
}

export interface EscrowVerificationServiceOptions {
  ttlSeconds?: number;
  /** Optional cache override for tests; null disables caching. */
  cache?: VerificationCacheClient | null;
}

function isoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function collectTransactionHashes(escrow: IEscrow): string[] {
  const hashes = new Set<string>();
  for (const tx of escrow.transactions ?? []) {
    if (tx?.hash) hashes.add(tx.hash.trim());
  }
  for (const hash of [
    escrow.lockTransactionHash,
    escrow.releaseTransactionHash,
    escrow.refundTransactionHash,
  ]) {
    if (hash) hashes.add(hash.trim());
  }
  hashes.delete('');
  return Array.from(hashes);
}

export class EscrowVerificationService {
  private readonly ttlSeconds: number;
  private readonly cacheOverride: VerificationCacheClient | null | undefined;

  constructor(options: EscrowVerificationServiceOptions = {}) {
    this.ttlSeconds = options.ttlSeconds ?? env.ESCROW_VERIFICATION_CACHE_TTL_SECONDS;
    this.cacheOverride = options.cache;
  }

  /**
   * Return the versioned on-chain proof for an escrow addressed by its
   * MongoDB ObjectId or Soroban contract id.
   *
   * States with no correlated EventLog entry are returned as
   * `verified: false` / `verificationStatus: 'unverified'`. Only verified
   * payloads are eligible for the Redis proof cache.
   */
  async getVerificationProof(escrowIdentifier: string): Promise<EscrowVerificationProofDTO> {
    const identifier = typeof escrowIdentifier === 'string' ? escrowIdentifier.trim() : '';
    if (!identifier) {
      throw new AppError('Escrow ID is required.', httpStatus.BAD_REQUEST);
    }
    if (!Types.ObjectId.isValid(identifier) && !identifier.startsWith('C')) {
      throw new AppError('Invalid escrow ID format.', httpStatus.BAD_REQUEST);
    }

    const cache = this.resolveCache();
    const cacheKey = `${ESCROW_VERIFICATION_CACHE_PREFIX}:${identifier}`;
    const cached = await this.readCache(cache, cacheKey);
    if (cached) return { ...cached, cached: true };

    const escrow = Types.ObjectId.isValid(identifier)
      ? await Escrow.findById(identifier)
      : await Escrow.findOne({ contractId: identifier });

    if (!escrow) {
      throw new AppError('Escrow not found.', httpStatus.NOT_FOUND);
    }

    const proof = await this.buildProof(escrow);

    if (proof.verified) {
      await this.writeCache(cache, cacheKey, proof);
    }

    return proof;
  }

  /** Derive ledger/transaction proof from EventCorrelation + EventLog rows. */
  private async buildProof(escrow: HydratedDocument<IEscrow>): Promise<EscrowVerificationProofDTO> {
    const escrowId = String(escrow._id);
    const deliveryId = String(escrow.delivery);
    const contractId = escrow.contractId ?? null;
    const hashes = collectTransactionHashes(escrow);

    const entityIds = Array.from(
      new Set([escrowId, deliveryId, contractId].filter((value): value is string => !!value)),
    );

    const correlations = await EventCorrelation.find({
      entityType: 'escrow',
      entityId: { $in: entityIds },
    }).lean();

    const correlatedHashes = correlations
      .map((correlation) => correlation.transactionHash)
      .filter((hash): hash is string => typeof hash === 'string' && hash.length > 0);
    const correlatedLogIds = correlations
      .map((correlation) => correlation.eventLogId)
      .filter((id): id is Types.ObjectId => Boolean(id));

    const allHashes = Array.from(new Set([...hashes, ...correlatedHashes]));

    const orQueries: Record<string, unknown>[] = [];
    if (allHashes.length > 0) {
      orQueries.push({ transactionHash: { $in: allHashes } });
    }
    if (correlatedLogIds.length > 0) {
      orQueries.push({ _id: { $in: correlatedLogIds } });
    }
    if (contractId) {
      orQueries.push({ contractId });
    }
    orQueries.push(
      { 'eventData.escrowId': { $in: [escrowId, contractId].filter(Boolean) } },
      { 'eventData.escrow_id': { $in: [escrowId, contractId].filter(Boolean) } },
      { 'eventData.deliveryId': deliveryId },
      { 'eventData.delivery_id': deliveryId },
    );

    const rawEvents = await EventLog.find({ $or: orQueries })
      .sort({ ledgerSequence: 1, createdAt: 1 })
      .lean();

    // Only count events that actually reference this escrow/delivery or one of
    // its recorded transaction hashes, so a shared contractId can never leak
    // another escrow's proof onto this one.
    const escrowHashSet = new Set(allHashes);
    const events = rawEvents.filter((event) => {
      if (escrowHashSet.has(event.transactionHash)) return true;
      const data = (event.eventData ?? {}) as Record<string, unknown>;
      const candidates = [data.escrowId, data.escrow_id, data.deliveryId, data.delivery_id]
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim());
      return (
        candidates.includes(escrowId) ||
        candidates.includes(deliveryId) ||
        (contractId !== null && candidates.includes(contractId))
      );
    });

    const escrowTxByHash = new Map(
      (escrow.transactions ?? []).map((tx) => [tx.hash.trim(), tx] as const),
    );

    const transactions: EscrowTransactionProofDTO[] = events.map((event) => {
      const tx = escrowTxByHash.get(event.transactionHash);
      return {
        transactionHash: event.transactionHash,
        type: tx?.type ?? event.eventType,
        eventType: event.eventType,
        ledgerSequence: event.ledgerSequence ?? tx?.ledger ?? null,
        confirmedAt: isoDate(event.processedAt ?? event.createdAt ?? tx?.recordedAt),
        eventLogId: String(event._id),
      };
    });

    const verified = transactions.length > 0;
    const ledgers = transactions
      .map((tx) => tx.ledgerSequence)
      .filter((ledger): ledger is number => typeof ledger === 'number' && Number.isFinite(ledger));
    const timestamps = transactions
      .map((tx) => tx.confirmedAt)
      .filter((value): value is string => typeof value === 'string');

    const latestTransaction = verified ? transactions[transactions.length - 1] : null;
    const transactionHashes = Array.from(new Set(transactions.map((tx) => tx.transactionHash)));

    return {
      schemaVersion: ESCROW_VERIFICATION_DTO_VERSION,
      dtoVersion: ESCROW_VERIFICATION_DTO_VERSION,
      escrowId,
      deliveryId,
      contractId,
      status: escrow.status,
      verified,
      verificationStatus: verified ? 'verified' : 'unverified',
      ledgerSequence: ledgers.length > 0 ? Math.max(...ledgers) : null,
      transactionHash: latestTransaction?.transactionHash ?? null,
      transactionHashes,
      confirmedAt: timestamps.length > 0 ? timestamps[timestamps.length - 1] : null,
      confirmationCount: transactions.length,
      transactions,
      cached: false,
    };
  }

  private resolveCache(): VerificationCacheClient | null {
    if (this.cacheOverride !== undefined) return this.cacheOverride;
    try {
      if (typeof getRedisClient !== 'function') return null;
      const client = getRedisClient();
      return (client ?? null) as unknown as VerificationCacheClient | null;
    } catch {
      return null;
    }
  }

  private async readCache(
    cache: VerificationCacheClient | null,
    key: string,
  ): Promise<EscrowVerificationProofDTO | null> {
    if (!cache) return null;
    try {
      const raw = await cache.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as EscrowVerificationProofDTO;
      if (
        !parsed ||
        parsed.schemaVersion !== ESCROW_VERIFICATION_DTO_VERSION ||
        parsed.verified !== true
      ) {
        return null;
      }
      return parsed;
    } catch (error) {
      logger.warn(
        `[EscrowVerificationService] Cache read failed — key=${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private async writeCache(
    cache: VerificationCacheClient | null,
    key: string,
    proof: EscrowVerificationProofDTO,
  ): Promise<void> {
    if (!cache) return;
    try {
      await cache.set(key, JSON.stringify({ ...proof, cached: false }), 'EX', this.ttlSeconds);
    } catch (error) {
      logger.warn(
        `[EscrowVerificationService] Cache write failed — key=${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private resolveActiveAbiVersion(escrow: IEscrow): string {
    const snapshot = contractAbiService.getSnapshot();
    const status = snapshot.contracts.find(
      (contract) => contract.contractId === escrow.contractId || contract.name === 'escrow',
    );
    return status?.currentVersion ?? status?.expectedVersion ?? env.CONTRACT_ABI_EXPECTED_VERSION;
  }
}

export const escrowVerificationService = new EscrowVerificationService();
export default escrowVerificationService;
