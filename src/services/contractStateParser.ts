import { Address, StrKey, scValToNative, xdr } from '@stellar/stellar-sdk';

/** Escrow states understood by the verification layer. */
export const KNOWN_ESCROW_STATUSES = [
  'funded',
  'released',
  'refunded',
  'expired',
  'disputed',
] as const;

export type KnownEscrowStatus = (typeof KNOWN_ESCROW_STATUSES)[number];

/**
 * Normalized status of an on-chain escrow.
 *
 * Unknown future contract variants are decoded as `unknown` with the original
 * value in `rawStatus`, instead of being silently mapped to a known status.
 */
export type EscrowContractStatus = KnownEscrowStatus | 'unknown';

/** Parties attached to an on-chain escrow. */
export interface EscrowParties {
  buyer?: string;
  seller?: string;
}

/** Domain representation of an escrow contract state. */
export interface ParsedEscrowContractState {
  status: EscrowContractStatus;
  /** Decimal string so i128 values above Number.MAX_SAFE_INTEGER keep precision. */
  balance: string;
  parties: EscrowParties;
  /** Unix timestamp or ledger deadline, as a safe number or decimal string. */
  deadline?: number | string;
  /** Original status string when `status` is `unknown`. */
  rawStatus?: string;
}

export type ContractStateParseErrorCode =
  | 'INVALID_ENCODING'
  | 'INVALID_STATE'
  | 'INVALID_STATUS'
  | 'INVALID_BALANCE'
  | 'INVALID_PARTIES'
  | 'INVALID_DEADLINE';

/** Typed error raised when contract state cannot be decoded safely. */
export class ContractStateParseError extends Error {
  public readonly code: ContractStateParseErrorCode;
  public readonly cause?: unknown;

  constructor(code: ContractStateParseErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'ContractStateParseError';
    this.code = code;
    this.cause = cause;
  }
}

const MAX_I128 = BigInt('170141183460469231731687303715884105727');
const STATUS_ALIASES: Record<string, KnownEscrowStatus> = {
  funded: 'funded',
  // Older contract builds emitted `locked` for the funded state.
  locked: 'funded',
  released: 'released',
  refunded: 'refunded',
  expired: 'expired',
  disputed: 'disputed',
};

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Convert Soroban-native values to JSON-safe values while keeping integer precision. */
function normalizeValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) ? numeric : value.toString();
  }
  if (value instanceof Address) return value.toString();
  if (value instanceof xdr.ScVal) {
    try {
      return normalizeValue(scValToNative(value));
    } catch (error) {
      throw new ContractStateParseError(
        'INVALID_ENCODING',
        'Contract state is not a decodable Soroban value.',
        error,
      );
    }
  }
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([key, entry]) => [
        String(normalizeValue(key)),
        normalizeValue(entry),
      ]),
    );
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, normalizeValue(entry)]),
    );
  }
  return value;
}

function parseDecimalInteger(
  value: unknown,
  field: string,
  code: ContractStateParseErrorCode,
): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new ContractStateParseError(code, `${field} must be non-negative.`);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new ContractStateParseError(code, `${field} must be a non-negative integer.`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new ContractStateParseError(code, `${field} exceeds the safe integer range.`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ContractStateParseError(code, `${field} must be a non-negative integer string.`);
    }
    return BigInt(trimmed);
  }
  throw new ContractStateParseError(code, `${field} must be a non-negative integer.`);
}

function parseStatus(value: unknown): { status: EscrowContractStatus; rawStatus?: string } {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ContractStateParseError('INVALID_STATUS', 'status must be a non-empty string.');
  }
  const raw = value.trim();
  const normalized = raw.toLowerCase().replace(/[\s-]+/g, '_');
  const mapped = STATUS_ALIASES[normalized];
  if (mapped) return { status: mapped };
  return { status: 'unknown', rawStatus: raw };
}

function parseBalance(record: UnknownRecord): string {
  const value = record.balance ?? record.amount;
  if (value === undefined || value === null) {
    throw new ContractStateParseError('INVALID_BALANCE', 'balance is required.');
  }
  const parsed = parseDecimalInteger(value, 'balance', 'INVALID_BALANCE');
  if (parsed > MAX_I128) {
    throw new ContractStateParseError('INVALID_BALANCE', 'balance exceeds the i128 maximum.');
  }
  return parsed.toString();
}

function parseAddress(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ContractStateParseError('INVALID_PARTIES', `parties.${field} must be a string.`);
  }
  const address = value.trim();
  if (!StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) {
    throw new ContractStateParseError(
      'INVALID_PARTIES',
      `parties.${field} must be a valid Stellar account or contract address.`,
    );
  }
  return address;
}

function parseParties(record: UnknownRecord): EscrowParties {
  const rawParties = record.parties;
  if (rawParties !== undefined && rawParties !== null && !isRecord(rawParties)) {
    throw new ContractStateParseError('INVALID_PARTIES', 'parties must be an object.');
  }
  const nested = isRecord(rawParties) ? rawParties : {};
  const buyerValue = nested.buyer ?? nested.payer ?? record.buyer ?? record.payer;
  const sellerValue = nested.seller ?? nested.payee ?? record.seller ?? record.payee;

  const parties: EscrowParties = {};
  if (buyerValue !== undefined && buyerValue !== null) {
    parties.buyer = parseAddress(buyerValue, 'buyer');
  }
  if (sellerValue !== undefined && sellerValue !== null) {
    parties.seller = parseAddress(sellerValue, 'seller');
  }
  if (parties.buyer === undefined && parties.seller === undefined) {
    throw new ContractStateParseError('INVALID_PARTIES', 'parties must include a buyer or seller.');
  }
  return parties;
}

function parseDeadline(record: UnknownRecord): number | string | undefined {
  const value = record.deadline ?? record.expiresAt ?? record.expires_at ?? record.lockExpiresAt;
  if (value === undefined || value === null) return undefined;
  const parsed = parseDecimalInteger(value, 'deadline', 'INVALID_DEADLINE');
  if (parsed > MAX_I128) {
    throw new ContractStateParseError('INVALID_DEADLINE', 'deadline exceeds the i128 maximum.');
  }
  const numeric = Number(parsed);
  return Number.isSafeInteger(numeric) ? numeric : parsed.toString();
}

/**
 * Decode an escrow contract state from a Soroban `ScVal` or native value into
 * a validated domain object. Throws {@link ContractStateParseError} on malformed
 * input and never invents a status for unreadable state.
 */
export function parseEscrowContractState(input: unknown): ParsedEscrowContractState {
  let normalized: unknown;
  try {
    normalized = normalizeValue(input);
  } catch (error) {
    if (error instanceof ContractStateParseError) throw error;
    throw new ContractStateParseError(
      'INVALID_ENCODING',
      'Contract state could not be decoded.',
      error,
    );
  }

  if (!isRecord(normalized)) {
    throw new ContractStateParseError('INVALID_STATE', 'Contract state must be an object.');
  }

  const { status, rawStatus } = parseStatus(normalized.status);
  const balance = parseBalance(normalized);
  const parties = parseParties(normalized);
  const deadline = parseDeadline(normalized);

  return {
    status,
    balance,
    parties,
    ...(deadline !== undefined ? { deadline } : {}),
    ...(rawStatus !== undefined ? { rawStatus } : {}),
  };
}

/** Alias kept for callers that refer to the decode step by its action name. */
export const decodeEscrowContractState = parseEscrowContractState;
