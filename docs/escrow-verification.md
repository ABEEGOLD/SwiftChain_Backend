# Escrow verification and public proofs

Successful verification stamps each escrow with the response schema version and the active
contract ABI version. Records whose stored ABI differs from the active ABI are marked
`needsReverify` and can be queried from `GET /api/v1/admin/escrows/verification-schemas`.

When Soroban state has been archived, verification returns `availability: escrow_archived`, the
last persisted off-chain snapshot, the original `archivedAt` timestamp, and
`restoreRequired: true`. A missing database record remains a distinct 404 and is never reported
as archived.

Authenticated participants can create a signed public proof link with
`POST /api/v1/escrow/:escrowId/proof/public-link`. The signed payload includes the proof id,
network, and expiry. Public reads are rate limited and return `Retry-After` when throttled.
Expired links return `PROOF_LINK_EXPIRED`; proofs removed by retention return
`ESCROW_PROOF_EXPIRED`.

Proofs are retained for `ESCROW_PROOF_RETENTION_DAYS` and purged in bounded batches. Proofs held
for an open dispute or audit are excluded. Operational counters are exposed from `/metrics`.
