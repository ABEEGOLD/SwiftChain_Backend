# QR Handoff Content Specification v2

## Status

This document is the normative specification for QR payload version 2. It describes the format
that scanners, frontends, and integrators must implement. The specification is not an assertion
that every current backend deployment has switched to v2.

The current v1 implementation is in:

- `src/services/deliveryService.ts` - generates the QR image and outer JSON payload
- `src/utils/qrToken.ts` - generates and verifies the signed token
- `src/controllers/handoffController.ts` - receives handoff verification requests
- `src/routes/delivery.routes.ts` - exposes `/api/v1/deliveries/:id/qrcode` and
  `/api/v1/deliveries/:id/handoff/verify`
- `src/services/handoffService.ts` - retrieves the delivery and performs database-backed,
  single-use verification

## Goals

QR handoff content is an explicit, machine-readable contract. A scanner must be able to:

1. identify the format and required contract;
2. validate an expiry and HMAC signature locally;
3. send the signed token to the backend verification endpoint; and
4. reject unsupported or ambiguous content before making a verification request.

All delivery and handoff state remains authoritative in the database. A cryptographically valid
QR payload does not make a handoff successful until the verification endpoint confirms the
delivery status, token hash, expiry, and single-use state against the delivery record.

## Data model

### Outer QR JSON

The plain text encoded in the QR is canonical JSON with exactly these top-level fields:

```json
{
  "contract": "swiftchain.handoff",
  "deliveryId": "64b64c4f3f2e4b0012345678",
  "expiresAt": "2026-12-20T13:27:26.650Z",
  "token": "eyJjb250cmFjdCI6InN3aWZ0Y2hhaW4uaGFuZG9mZiIsInZlcnNpb24iOjJ9.0p9JbGmJ4Q",
  "v": 2
}
```

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `v` | integer | yes | Exact format version. v2 consumers require `2`. |
| `contract` | string | yes | Exact value `swiftchain.handoff`. This prevents another SwiftChain contract from being interpreted as a handoff. |
| `deliveryId` | string | yes | MongoDB ObjectId in canonical lowercase hexadecimal form. |
| `token` | string | yes | Compact signed v2 token described below. |
| `expiresAt` | RFC 3339 string | yes | UTC ISO 8601 timestamp. Must exactly match the token payload expiry. |

Unknown fields are permitted for forward-compatible transport metadata, but consumers must not
use them for verification and must ignore them rather than reserialize them. Implementations
must reject missing required fields and duplicate JSON object keys.

### Inner token payload

The token is a two-segment compact string:

```text
<base64url payload>.<base64url signature>
```

The payload segment decodes to canonical JSON:

```json
{
  "contract": "swiftchain.handoff",
  "deliveryId": "64b64c4f3f2e4b0012345678",
  "expiresAt": "2026-12-20T13:27:26.650Z",
  "issuedAt": "2026-12-20T12:57:26.650Z",
  "nonce": "b4a0cae9-6f19-4d5d-8d65-26e4eb6e0d42",
  "v": 2
}
```

| Field | Type | Rules |
| --- | --- | --- |
| `v` | integer | Exact value `2`. |
| `contract` | string | Exact value `swiftchain.handoff`. |
| `deliveryId` | string | Canonical ObjectId; must match outer `deliveryId`. |
| `expiresAt` | RFC 3339 string | UTC ISO 8601 timestamp; must match outer `expiresAt`. |
| `issuedAt` | RFC 3339 string | Timestamp when the token was issued. Must not be in the future. |
| `nonce` | string | Random 128-bit or stronger UUID value. A given nonce must not be reused. |

Additional payload fields are reserved for later compatible minor versions. A v2 implementation
must not reject unknown fields solely because they are present.

## Canonical serialization

Implementations use the following canonical rules:

1. Encode JSON in UTF-8.
2. Encode object keys in lexicographic order.
3. Use no insignificant whitespace.
4. Encode strings without escaping `/`, and preserve lowercase hex for ObjectIds.
5. Represent timestamps as UTC RFC 3339 strings ending in `Z`.
6. Represent integers in base 10 without leading zeroes or exponents.
7. Encode binary values as unpadded Base64URL (`base64url`, RFC 4648 section 5).
8. Do not include the outer JSON envelope in the HMAC input.

The canonical outer JSON payload is the QR text itself. The canonical token payload is the
UTF-8 JSON used to produce the payload Base64URL segment. `expiresAt` and `issuedAt` must be
valid RFC 3339 timestamps; scanners must reject noncanonical timezone offsets.

## Signature format

The signature algorithm is HMAC-SHA-256:

```text
HMAC-SHA256(QR_TOKEN_SECRET, ASCII(payloadSegment))
```

The 32-byte result is encoded with unpadded Base64URL. The signature segment must decode to
exactly 32 bytes. The server must compare signatures with a constant-time comparison.

The v2 signing key is `QR_TOKEN_SECRET`. For backward compatibility, deployments may continue
to derive a key from `JWT_SECRET` when `QR_TOKEN_SECRET` is absent, as the current v1 utility
does. New deployments must configure `QR_TOKEN_SECRET` independently and keep it at least 16
characters. Never place the secret or a raw private key in QR content or API responses.

## Expiry and one-time use

The default v1-compatible lifetime is 1,800 seconds. The accepted configured range is 1 to
86,400 seconds. `QR_TOKEN_TTL_SECONDS` controls generation.

A consumer must evaluate expiry as:

```text
nowEpochMilliseconds >= expiresAtEpochMilliseconds
```

In this implementation, `expiresAt` is a millisecond instant. Client scanners may show a warning
before expiry but must not extend it. Servers must use server time and must not accept a token
after `expiresAt`.

`issuedAt` must be no more than 5 minutes in the future relative to server time. A token whose
`issuedAt` is later than that is not usable. This optional clock-tolerance rule does not extend
`expiresAt`.

The delivery verification endpoint must atomically require:

- delivery `_id` equals `deliveryId`;
- delivery status is `IN_PROGRESS`;
- stored `handoffTokenHash` equals SHA-256 of the exact QR token;
- stored `handoffTokenExpiresAt` is in the future;
- `handoffTokenUsedAt` is absent.

Successful verification sets `handoffTokenUsedAt` and is one-time use. Replay, mismatch,
invalid signature, expiry, and database state failures must be reported with distinct outcomes
without trusting unsigned fields.

## Version negotiation

A scanner must negotiate by outer payload structure, never by URL or delivery status:

1. Try strict UTF-8 JSON decoding.
2. Reject duplicate JSON keys.
3. If `v === 2` and `contract === "swiftchain.handoff"`, use the v2 parser.
4. If neither `v` nor `contract` identifies v2, try the v1 compatibility parser.
5. If `v` is present and greater than `2`, reject with `unsupported-version`.
6. If `v` is present and is not an integer or is lower than `1`, reject with `invalid-version`.
7. Never silently reinterpret an unknown contract or an ambiguous payload.

An API endpoint's `/api/v1/...` route version identifies the REST API and is independent of the
QR content `v` field. A v1 REST endpoint may accept v2 QR content during rollout.

### v1 compatibility format

V1 is the format currently emitted by `deliveryService.ts`:

```json
{
  "deliveryId": "64b64c4f3f2e4b0012345678",
  "token": "eyJkZWxpdmVyeUlkIjoiNjRiNjRjNGYzZjJlNGIwMDEyMzQ1Njc4IiwiZXhwaXJlcy..."
  "type": "swiftchain_handoff"
}
```

The v1 token is Base64URL of JSON containing `deliveryId`, `expiresAt`, `nonce`, and `signature`.
The v1 signature is lowercase hex in the inner JSON, and the signing input is:

```text
<deliveryId>:<expiresAtEpochMilliseconds>:<nonce>
```

The v1 outer JSON has no `v` field and no independent `contract` field. Its `type` field is
the compatibility discriminator. Scanners and backends must recognize v1 only when:

- `type === "swiftchain_handoff"`;
- `v` is absent;
- `contract` is absent; and
- the token decodes to a valid v1 JSON object.

Do not convert a v1 token into v2 merely by copying fields. If v1 is accepted, verify it with
the v1 algorithm and compare the delivery, expiry, signature, and database state.

## Verification pseudocode

```text
function verifyQrText(qrText, expectedDeliveryId, nowMs):
    payload = decodeStrictJson(qrText)
    requireNoDuplicateKeys(payload)

    if payload.v == 2:
        require payload.contract == "swiftchain.handoff"
        require payload.deliveryId is canonical ObjectId
        require payload.expiresAt is canonical UTC RFC3339
        require payload.token is compact two-segment Base64URL

        payloadSegment, signatureSegment = splitOnce(payload.token, ".")
        inner = decodeStrictCanonicalJson(base64UrlDecode(payloadSegment))
        require inner.v == 2
        require inner.contract == "swiftchain.handoff"
        require inner.deliveryId == payload.deliveryId
        require inner.expiresAt == payload.expiresAt
        require inner.issuedAt is canonical UTC RFC3339
        require inner.nonce is a UUID
        require epochMilliseconds(inner.issuedAt) <= nowMs + 300000
        require nowMs < epochMilliseconds(inner.expiresAt)

        signature = base64UrlDecode(signatureSegment)
        require length(signature) == 32
        expected = hmacSha256(QR_TOKEN_SECRET, ascii(payloadSegment))
        require constantTimeEqual(signature, expected)
        require postExactQrTokenToApi(payload.token)

    else if payload.v is absent and payload.type == "swiftchain_handoff":
        inner = decodeStrictJson(base64UrlDecode(payload.token))
        require inner.deliveryId == payload.deliveryId
        require inner.deliveryId == expectedDeliveryId
        require nowMs < inner.expiresAt

        signingInput = inner.deliveryId + ":" +
                       inner.expiresAt + ":" + inner.nonce
        expected = hmacSha256Hex(QR_TOKEN_SECRET, signingInput)
        require constantTimeEqualHex(inner.signature, expected)
        require postLegacyQrTokenToApi(payload.token)

    else if payload.v is an integer and payload.v > 2:
        return unsupportedVersion(payload.v)

    else:
        return invalidFormat
```

For v2, the scanner sends the original v2 outer JSON or the exact `token` according to the API
contract. `POST /api/v1/deliveries/:id/handoff/verify` currently consumes `{ "token": "<token>" }`
and resolves the delivery ID from the route. Integrations must send the exact token string and
must not base64-encode or trim it.

## Example v2 verification request

The outer QR text:

```json
{"contract":"swiftchain.handoff","deliveryId":"64b64c4f3f2e4b0012345678","expiresAt":"2026-12-20T13:27:26.650Z","token":"eyJjb250cmFjdCI6InN3aWZ0Y2hhaW4uaGFuZG9mZiIsImRlbGl2ZXJ5SWQiOiI2NGI2NGM0ZjNmMmU0YjAwMTIzNDU2NzgiLCJleHBpcmVzQXQiOiIyMDI2LTEyLTIwVDEzOjI3OjI2LjY1MFoiLCJpc3N1ZWRBdCI6IjIwMjYtMTItMjBUMTI6NTc6MjYuNjUwWiIsIm5vbmNlIjoiYjRhMGNhZTktNmYxOS00ZDVkLThkNjUtMjZlNGViNmUwZDQyIiwidiI6Mn0.signatureSegmentBase64Url"}
```

The verification request:

```http
POST /api/v1/deliveries/64b64c4f3f2e4b0012345678/handoff/verify
Authorization: Bearer <access-token>
Content-Type: application/json

{
  "token": "<exact compact v2 token>"
}
```

Example verification success:

```json
{
  "success": true,
  "data": {
    "verified": true,
    "deliveryId": "64b64c4f3f2e4b0012345678",
    "expiresAt": "2026-12-20T13:27:26.650Z",
    "proofReference": "<database or proof reference>",
    "verificationReference": "<timestamp>"
  },
  "message": "Handoff verified"
}
```

The example signature is illustrative only and must not be used as a credential or accepted token.

## Rollout and deprecation

Rollout is a compatibility phase, not a flag day:

1. **Prepare** - Deploy v2 parsing and verification code behind the existing API. Configure
   `QR_TOKEN_SECRET` and rotate it through an operational secret-management process.
2. **Parallel generation** - Publish v2 QR content for newly generated handoffs. Continue
   accepting v1 for already printed, shared, or cached QR codes.
3. **Scanner rollout** - Require scanners to support v2 and retain v1 fallback. Emit
   `unsupported-version` for unknown future versions rather than trying them.
4. **V1 warning phase** - Start counting v1 scans and log/emit a deprecation metric. Frontends
   should show a non-blocking migration warning until the compatibility window closes.
5. **V1 deprecation** - Stop generating v1 content after all active v1 expiry windows are outside
   the operational retention period. Maintain server acceptance only while compatible clients and
   printed codes are still in circulation.
6. **V1 removal** - Remove v1 parsing and signing code only after telemetry shows an acceptable
   zero v1 scan rate for at least one configured maximum-TTL interval and a security/operations
   review approves removal.

A successful rollout must not shorten a previously issued v1 token's effective expiry or make
a v1 token reusable. Any secret rotation must support overlap for the complete maximum
generation-to-verification window or force immediate invalidation of outstanding QR codes.

### Feature flag & sunset policy

- **Feature flag (`QR_V1_ALLOWED`)**: Defaults to `true`. While enabled, `src/services/qrTokenService.ts`
  routes legacy v1 HMAC tokens through the v1 verification path, logs a structured `qr_v1_legacy_used`
  warning, and increments the `qr_v1_legacy_used_total` Prometheus counter. Verification responses
  include `tokenVersion: 1` and `legacy: true` for v1 tokens (`tokenVersion: 2`, `legacy: false` for v2).
- **Sunset date policy**:
  1. Monitor `qr_v1_legacy_used_total` and `qr_v1_legacy_used` logs until v1 traffic drops to zero
     for at least one full maximum token TTL window (24 hours / 86,400 seconds) after all clients
     have upgraded to v2 generation.
  2. Announce the v1 sunset date at least 14 days in advance, then set `QR_V1_ALLOWED=false` in
     production to reject legacy v1 payloads before removing v1 code in a subsequent release.

## Security requirements

- Reject noncanonical JSON, duplicate keys, unknown algorithms, malformed Base64URL, and signature
  segments of the wrong length.
- Use constant-time signature comparison.
- Bind verification to the delivery route ID and database record.
- Store only SHA-256 token hashes and expiry state; never store the complete token in plaintext.
- Validate the ObjectId before database access.
- Use server time for expiry and never accept the outer `expiresAt` without matching inner state.
- Apply rate limits and audit invalid, expired, mismatched, and reused outcomes.
- Rotate `QR_TOKEN_SECRET` through a documented overlap process and revoke outstanding tokens
  when necessary.

## API and documentation cross-references

- REST API versioning: `backend/docs/api-versioning.md`
- QR implementation utility: `src/utils/qrToken.ts`
- QR generation: `src/services/deliveryService.ts`
- QR verification service: `src/services/handoffService.ts`
- QR verification controller: `src/controllers/handoffController.ts`
- QR routes: `src/routes/delivery.routes.ts`
- Delivery database fields: `src/models/Delivery.ts`
