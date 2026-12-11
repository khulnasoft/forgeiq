# ForgeIQ v0.2.4 — PostgreSQL Acceptance & Multi-worker Reliability

**Status:** implementation in progress  
**Branch:** \`feat/v0.2.4-postgres-queue-acceptance\`

## Scope

Validate the v0.2.3 durable queue against a real PostgreSQL server and exercise the complete webhook-to-review orchestration path.

## Added

- PostgreSQL 16 service container in GitHub Actions verification.
- Real integration suite applies \`001_github_review_queue.sql\` before running.
- Concurrent duplicate delivery acceptance.
- Sixteen-worker distinct-claim acceptance using PostgreSQL row locking.
- Lease expiry recovery and stale owner acknowledgement/heartbeat rejection.
- Exhausted lease dead-letter and operator replay acceptance.
- Signed webhook → transactional enqueue → claim → review worker → mocked review publisher → queue acknowledgement.
- \`pg\` is scoped to \`@forgeiq/github\` development dependencies; production callers still supply a compatible \`PgPoolLike\`.

## Verification gates

- [ ] GitHub Actions PostgreSQL 16 integration suite passes (six integration scenarios).
- [ ] Full workspace typecheck, test and build passes.
- [ ] No skipped PostgreSQL tests in CI.
- [ ] Repeat concurrency suite to check for intermittent duplicate claims.
- [ ] Validate the same migration and adapter against the production PostgreSQL major version.
- [ ] Perform a disposable GitHub App integration test with a human-reviewed PR.

## Boundary

The end-to-end integration test uses a real PostgreSQL database but mocks GitHub token exchange, PR snapshot retrieval and review publication. It does not deploy a webhook HTTP server, worker process supervisor or production GitHub App. No automatic approval or merge behavior is introduced.
