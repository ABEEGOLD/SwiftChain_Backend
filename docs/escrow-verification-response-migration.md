# Escrow Verification Response Migration Note

## v1.1 — on-chain balance verification (Issue #349)

`version` is now `"1.1"`. The `balances` block gains four fields; nothing was
removed or renamed, so a consumer reading `amount`, `assetCode` or
`assetIssuer` needs no change beyond accepting the new version string.

```jsonc
"balances": {
  "amount": 125,
  "assetCode": "XLM",
  "assetIssuer": null,
  "balanceMatch": "match",        // "match" | "mismatch" | "unavailable"
  "onChainBalance": "1250000000", // stroops, string; null when unreadable
  "localBalance": "1250000000",   // stroops, string
  "balanceReason": null           // why it failed, or how the figures differed
}
```

`balanceMatch` reports whether the balance the escrow contract actually holds
agrees with the locked amount on record.

**`unavailable` is not a weaker `mismatch`.** It means the comparison could not
be made at all — no contract id, an unreachable RPC node, or a missing or
malformed contract entry. Those are operational problems, never evidence of a
discrepancy. Only a confirmed `mismatch` is counted in
`swiftchain_escrow_balance_mismatch_total{asset}` and surfaced at
`GET /api/v1/admin/escrows/flagged?type=balance_mismatch`.

The comparison is exact and runs in stroops on `bigint`: the local amount is
converted *up* rather than the contract balance converted down, because
comparing in the larger unit would let sub-unit drift pass as a match.

These fields are inside the signed envelope, so the HMAC attestation now covers
the comparison too — an attestation that the backend's own figure is
self-consistent would be worth little on its own.

Because verification is on the read path of all five endpoints below, a failed
balance read degrades to `unavailable` rather than failing the request. Reads
are cached for `SOROBAN_STATE_CACHE_TTL_MS`, which bounds the added latency.


This note covers the migration from ad-hoc escrow verification payloads to the canonical, versioned `EscrowVerificationResponse` DTO (Issue #357).

## What changed

All escrow verification responses now use the same strict DTO (`version: "1.0"`) defined in `src/interfaces/escrowVerification.ts` and serialized via `serializeEscrowVerificationResponse()`.

Applies to:
- `GET /api/v1/escrow/delivery/:deliveryId`
- `GET /api/v1/escrow/contract/:contractId`
- `GET /api/v1/escrow/:escrowId/verification`
- `GET /api/v1/indexer/escrows/:escrowId`
- Delivery timeline proof attachments (`DeliveryEvent.payload.escrowVerification`) emitted for escrow verification/release milestones

## Canonical shape (v1.0)

```json
{
  "version": "1.0",
  "status": "pending|locked|released|refunded|disputed|expired|resolved",
  "stale": false,
  "proof": {
    "ledger": 123456,
    "transactionHash": "...",
    "confirmationCount": 3
  },
  "timestamps": {
    "createdAt": "2026-01-01T00:00:00.000Z",
    "updatedAt": "2026-01-01T00:00:00.000Z",
    "lockedAt": "2026-01-01T00:00:00.000Z",
    "releasedAt": null,
    "refundedAt": null,
    "verifiedAt": "2026-01-01T00:00:10.000Z"
  },
  "balances": {
    "amount": 150,
    "assetCode": "XLM",
    "assetIssuer": null
  },
  "attestation": {
    "algorithm": "HMAC-SHA256",
    "signature": "<64-char-hex-hmac-sha256>",
    "signedAt": "2026-01-01T00:00:10.000Z"
  }
}
```

Field semantics:
- `version`: DTO contract version (`1.0`).
- `status`: persisted escrow lifecycle status.
- `stale`: `true` when Soroban RPC/latest ledger is behind the persisted proof/indexer checkpoint; stale responses must not be treated as fresh on-chain proof.
- `proof.ledger` / `proof.transactionHash`: on-chain proof for the current lifecycle state (may be `null` when unavailable).
- `proof.confirmationCount`: ledgers from proof ledger through observed latest ledger (`0` when unknown/not confirmed).
- `timestamps.*`: persisted lifecycle timestamps; `verifiedAt` is when the response was verified.
- `balances`: persisted escrow amount/asset (not a live contract balance read).
- `attestation`: HMAC-SHA256 signature over the unsigned canonical payload; `null` when the proof is stale or cannot be attested.

## Migration guidance for internal consumers

Old ad-hoc shapes (top-level fields like `escrowId`, `deliveryId`, `contractId`, `verified`, `ledger`, `transactionHash`, flat timestamps, or endpoint-specific wrappers) are no longer returned by verification endpoints.

Update consumers as follows:
- Read `status`, not custom `verified`/state booleans.
- Read proof data from `proof.*` (`ledger`, `transactionHash`, `confirmationCount`).
- Read amounts/assets from `balances.*` (`amount`, `assetCode`, `assetIssuer`).
- Read timestamps from `timestamps.*` (use `timestamps.verifiedAt` for verification time).
- Treat `stale: true` as non-fresh proof; do not expect `attestation` when stale.
- For timeline attachments, read `DeliveryEvent.payload.escrowVerification` (full DTO), not ad-hoc proof fields.

## Compatibility notes

- The DTO is strict (`zod` `.strict()`): unknown fields are not emitted.
- New fields should only be added in a backward-compatible way (or with a version bump) to avoid breaking typed consumers.
- Consumers should branch on `version` when future DTO versions are introduced.
