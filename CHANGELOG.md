# Changelog

## 0.2.4 — PostgreSQL Acceptance & Multi-worker Reliability (in progress)

### Added

- Added eleven real PostgreSQL integration scenarios for concurrent delivery deduplication, multi-worker claims, lease recovery, same-worker fencing, same-head serialization, lease-loss cancellation, malformed-payload dead-lettering, claim attempt ceilings, retry budgets, dead-letter replay and webhook-to-review orchestration.
- Added per-claim fencing tokens so stale attempts cannot acknowledge, heartbeat or retry a replacement lease that reuses the same worker ID.
- Added `runGitHubReviewWorkerOnce`, which heartbeats while processing, aborts work on lease loss and never acknowledges or retries a reclaimed job.
- Dead-letter malformed stored payloads as `INVALID_JOB` so one bad row cannot block later valid jobs.
- Enforced `attempts < maxAttempts` for queued jobs and used `clock_timestamp()` for lease expiry so delayed claims cannot commit already-expired leases.
- Serialized review processing and publication by repository/pull-request/head with a PostgreSQL advisory lock.
- Restricted persisted retry reasons to the exported `GITHUB_REVIEW_FAILURE_CODES` allowlist instead of accepting any uppercase string.
- Integration tests create and drop a disposable database instead of truncating the configured database.
- Updated GitHub Actions verification to run against a PostgreSQL 16 service container and pass `FORGEIQ_POSTGRES_URL` through Turbo's strict environment filtering.
- Added a scoped `pg` development dependency for the integration test transport; the production library continues to accept a host-provided pool through its structural interface.

### Verification status

- CI results and live PostgreSQL integration outcomes are pending the feature-branch workflow run.
- Production PostgreSQL version compatibility and live GitHub App review publication remain separate deployment acceptance checks.

## 0.2.3 — Durable GitHub Review Queue (in progress)

### Added

- Added a PostgreSQL inbox/outbox adapter that persists normalized GitHub deliveries and review jobs atomically.
- Added concurrent-safe `SKIP LOCKED` job claims, expiring leases and lease heartbeats.
- Added bounded retry, expiry recovery, dead-letter inspection and operator-approved replay.
- Added payload allowlisting so unexpected runtime properties such as tokens are not persisted, plus fixed failure codes instead of raw exception messages.

### Verification status

- Queue adapter unit tests use a scripted PostgreSQL client; they do not replace integration tests against a real PostgreSQL server.
- PostgreSQL migration application, multi-process locking tests and full workspace verification remain release gates.

## 0.2.1 — AI Model Integration & Review Intelligence

### Added

- Added an SDK-free OpenAI-compatible Chat Completions adapter using Node.js `fetch`.
- Added strict JSON Schema output by default, with JSON mode for compatible gateways.
- Added configurable model name, API base URL, timeout, retry policy and output-token budget.
- Added five specialist review passes: security, correctness, reliability, performance and testing.
- Added `ReviewModelRouter` for specialist-specific provider/model overrides.
- Added cross-specialist finding reconciliation and stronger-severity/confidence retention.
- Added best-effort secret redaction before model submission and masked evidence in reports.
- Added provider request IDs, token usage, latency and optional explicitly-priced cost telemetry.
- Added CLI opt-in model configuration; credentials are read only from environment variables.

### Verification

- TypeScript project-reference build passed.
- 51 automated tests passed across contracts, Git, GitHub, repository intelligence, reviewer and CLI packages.
- End-to-end reviewer test passed using a mocked OpenAI-compatible HTTP response, including finding validation and usage telemetry.
- Full CLI smoke test passed against a local mock model server: one provider call, one evidence-validated AI finding and token/request-ID telemetry.
- Live HTTP timeout, redirect rejection and provider-error redaction tests passed.
- No live API key, live provider request or paid model call was used.

### Limitations

- Live interoperability with a configured provider/model remains to be verified by the repository owner.
- Secret redaction is heuristic and cannot guarantee detection of every credential format.
- No labeled golden dataset or human-reviewed precision/recall release gate is included yet.
- PR inline-comment publishing, CI status checks and hosted webhook worker remain future work.

## 0.2.0 — AI Code Reviewer Engine

- Added the deterministic TypeScript/JavaScript changed-line review engine and starter security, correctness, reliability and maintainability rules.
- Added normalized findings with severity, confidence, category, evidence, recommendations and stable fingerprints.
- Added provider-neutral AI review contracts and local validation of model findings against changed-line evidence.
- Added JSON/Markdown code-review reports and the `forgeiq review` CLI command.
- Added reviewer and CLI tests; the release verification recorded 30 passing automated tests.
- The v0.2.0 CLI used deterministic checks only; v0.2.1 adds the first built-in model adapter.

## 0.1.1 — Repository Intelligence Enhancement

### Added

- TypeScript `paths` alias resolution across inherited and nested tsconfig files.
- Workspace package discovery from pnpm and npm/Yarn workspace declarations.
- Package ownership for indexed files and workspace dependency graph generation.
- Conditional `package.json#exports` and subpath wildcard resolution, including `.d.ts` to source fallback.
- Persistent content-hash-backed AST cache with cache metrics, cache directory override and cache bypass.
- Bounded concurrent file indexing.
- GitHub webhook HMAC verification and pull-request event normalization.
- RS256 GitHub App JWT generation and installation-token exchange.
- GitHub REST pull-request metadata and paginated patch ingestion.
- `github-pr` CLI command with environment-only token input.

### Changed

- Shared contracts and package versions bumped to `0.1.1`.
- Repository context reports now include workspace, import-resolution and cache details.
- TypeScript dependency aligned to `^5.8.3` for the verified compiler baseline.

### Verification

- TypeScript project-reference build passed.
- 22 automated tests passed.
- Local CLI scan and persistent-cache smoke tests passed.

### Known limitations

- pnpm/Turborepo install and lockfile generation remain unverified because package-registry access was unavailable in the build environment.
- GitHub REST and App-token tests use mock transports; no live GitHub API request was made.
- Hosted GitHub App receiver, secure private-key storage, durable queues, webhook deduplication/retries and PR comments are deferred to v0.1.2.
