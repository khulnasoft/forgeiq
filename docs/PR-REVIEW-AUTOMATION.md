# ForgeIQ v0.2.2 — GitHub Pull Request Review Automation

**Milestone status:** in progress  
**Implementation branch:** `feat/v0.2.2-pr-review-automation`

## Goal

Turn ForgeIQ's existing GitHub App authentication, webhook normalization, pull-request patch ingestion and evidence-validated reviewer into a safe PR feedback workflow.

The implementation now includes:
- A review publisher that ties feedback to a specific PR head SHA and maps inline comments only to added diff lines.
- A signature-verified webhook intake that normalizes actionable events and hands them to a host-owned durable queue using the GitHub delivery ID as the idempotency key.
- A queue-worker orchestration function that obtains a short-lived installation token, retrieves the current PR snapshot, rejects stale or incomplete snapshots, invokes an isolated analyzer callback, verifies the analyzed base/head SHAs, and publishes the review.

This is a reusable library worker contract with an optional PostgreSQL durable queue adapter. The HTTP server, PostgreSQL pool and deployed worker process remain host responsibilities.

## End-to-end flow

1. The HTTP host reads the exact raw request bytes and verifies `x-hub-signature-256` before parsing JSON.
2. `acceptGitHubPullRequestWebhook` normalizes `pull_request` events. It enqueues only `opened`, `synchronize`, `reopened`, and `ready_for_review`.
3. The `PostgresGitHubReviewQueue.enqueue` adapter writes the delivery inbox row and review job in one PostgreSQL transaction. The unique `deliveryId` constraint makes duplicate webhook delivery a no-op.
4. A durable worker calls `queue.claim(workerId)` to claim a job under a lease, then calls `processGitHubPullRequestReviewJob`; the job itself contains no App private key or installation token.
5. The worker exchanges the App JWT for a short-lived installation token and fetches the PR snapshot and file patches.
6. It exits without analysis if the PR is closed/draft, the event's base/head SHA is stale, or GitHub truncated the changed-file list.
7. The injected `analyze` callback must check out the exact snapshot head SHA in an isolated workspace, avoid executing untrusted PR code, and return a `CodeReviewResult` whose base/head SHAs match the snapshot.
8. The publisher rechecks the live PR head, suppresses a previously published same-head review marker, and submits one review. The default event is `COMMENT`.

## Webhook intake API

`acceptGitHubPullRequestWebhook({ rawBody, signatureHeader, eventName, deliveryId, webhookSecret, enqueue })`

- `rawBody` must be the exact request bytes (or exact UTF-8 text) used to calculate GitHub's HMAC.
- The signature is verified before JSON parsing. Invalid signatures, malformed JSON, missing delivery IDs and missing App installation IDs are rejected and never enqueued.
- Only `opened`, `synchronize`, `reopened` and `ready_for_review` create jobs. Other pull-request lifecycle actions are returned as `ignored`.
- The queue adapter returns `{ accepted: true }` for a new durable job and `{ accepted: false }` when the unique delivery ID already exists.
- If persistence fails, the error is propagated so the HTTP host can return a retryable response rather than acknowledge a lost delivery.

The intake function does not implement a database. Production storage must make delivery deduplication durable across restarts and concurrent webhook requests.

## Worker API

`processGitHubPullRequestReviewJob({ job, appId, privateKey, publisherLogin, analyze, ... })`

- `publisherLogin` is required and is forwarded to the publisher so it can recognize reviews authored by the configured ForgeIQ App account.
- Credentials stay in the worker process. The normalized job stores only the delivery/event metadata.
- `analyze({ snapshot, installationToken, tokenExpiresAt })` is injected by the host so it can use its isolated checkout and existing ForgeIQ review pipeline.
- The worker fails closed if the analysis reports a different base or head SHA, if the PR snapshot belongs to a different repository/PR, or if the file list is truncated.
- `stale`, `closed`, `draft`, and `skipped` outcomes are terminal for that delivery; the host should acknowledge them. Exceptions should be retried according to the host's bounded retry policy.
- The worker orchestrator does not own job state. `PostgresGitHubReviewQueue` supplies lease, heartbeat, retry, dead-letter listing and operator-approved replay operations; the host still owns polling cadence, process supervision and deployment.

## Publishing API

`publishGitHubPullRequestReview({ snapshot, result, token, publisherLogin, fetch, event, maxInlineComments })`

- `publisherLogin` is required and must be the GitHub login used by the installed ForgeIQ App (for example, an App bot login ending in `[bot]`). Duplicate suppression matches that login, the review marker and the exact head SHA; no `GET /user` request is made.
- `event` defaults to `COMMENT`. `REQUEST_CHANGES` requires explicit host configuration and at least one validated finding.
- There is deliberately no `APPROVE` event. ForgeIQ does not automatically approve or merge pull requests.
- Inline comments use GitHub's `line` and `side: RIGHT` fields. The deprecated diff `position` field is not used.
- Only findings on added lines with an available PR patch are eligible for inline comments. Findings on deleted/context-only lines, binary files, oversized files without a patch, duplicate locations, or findings beyond the configured limit are counted as skipped.
- Inline comment bodies contain the finding title, message and recommendation, but do not copy source evidence into GitHub comments.
- A deterministic marker `<!-- forgeiq:v0.2.2 head:<sha> -->` plus the host-supplied publisher login prevents another publisher call from posting the same ForgeIQ review for that SHA when it appears in the first page of PR reviews. Reviews by other users or Apps do not suppress ForgeIQ. Host-side durable delivery and job idempotency are still required for concurrent workers and reliable retries.
- Once GitHub accepts the review POST, the publisher preserves its review ID if the final PR-head read fails and returns `published_freshness_unknown`. If the read succeeds and detects a changed head, it returns `published_stale`.

## GitHub App permissions

The host needs:
- Metadata: read.
- Contents: read, for fetching/checking out reviewed source.
- Pull requests: read, for webhook processing and PR snapshot retrieval.
- Pull requests: write, to submit PR reviews and inline comments.

Subscribe to `pull_request` actions `opened`, `synchronize`, `reopened`, and `ready_for_review`. Keep webhook secrets, App private keys and installation tokens out of source code, logs, review bodies and queue payloads.

## Host deployment requirements

ForgeIQ ships the optional `PostgresGitHubReviewQueue` adapter and migrations, but the host still provisions the database, supplies the pool, runs the webhook server and supervises workers. Hosts that do not use the PostgreSQL adapter must provide an equivalent durable-intake and fenced-lease backend.

- HTTPS webhook endpoint, raw-body support and request-size limits.
- Durable unique delivery-ID constraint plus transactional inbox/outbox or equivalent.
- At-least-once durable queue with atomic claims/leases, bounded retries, jittered backoff and dead-letter handling.
- Acknowledge terminal worker outcomes; retry transient network, rate-limit and server failures.
- Secure private-key storage, rotation and access audit.
- Per-installation/repository permission checks and tenant isolation.
- Isolated exact-commit checkout; never execute untrusted PR lifecycle scripts merely to inspect source.
- Observability keyed by delivery ID, installation ID, repository and PR number; never log tokens or private keys.
- A disposable-repository integration test using minimum GitHub App permissions and a human review of the published feedback.

## Verification plan

- Unit tests for signature validation, malformed requests, actionable filtering and duplicate delivery handoff.
- Worker tests for successful orchestration, stale-head suppression, incomplete snapshots, SHA mismatch rejection and delivery identity validation.
- Publisher tests for diff line mapping, comment limits, duplicate review suppression, draft/closed handling and head changes during submission.
- TypeScript project-reference build and full workspace test suite.

## PostgreSQL durable queue (v0.2.3)

Apply the migrations before creating the adapter:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/github/migrations/001_github_review_queue.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/github/migrations/002_github_review_queue_fencing.sql
```

Use the host's existing PostgreSQL pool (no database driver is bundled by ForgeIQ):

```ts
import { Pool } from "pg";
import {
  PostgresGitHubReviewQueue,
  acceptGitHubPullRequestWebhook,
  processGitHubPullRequestReviewJob,
  runGitHubReviewWorkerOnce
} from "@forgeiq/github";

// The pool needs at least two connections because a per-head advisory lock is held
// on a dedicated connection while the worker heartbeats and acknowledges the job.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const queue = new PostgresGitHubReviewQueue(pool);

// In the HTTPS webhook handler, pass the durable enqueue adapter:
const accepted = await acceptGitHubPullRequestWebhook({
  rawBody,
  signatureHeader,
  eventName,
  deliveryId,
  webhookSecret,
  enqueue: (job) => queue.enqueue(job)
});

// In a supervised worker process:
async function runWorkerOnce() {
  const workerId = process.env.WORKER_ID ?? "forgeiq-worker-1";
  return runGitHubReviewWorkerOnce({
    queue,
    workerId,
    leaseMs: 120_000,
    heartbeatIntervalMs: 30_000,
    retryDelayMs: 30_000,
    // Return one of GITHUB_REVIEW_FAILURE_CODES. Never derive a code from raw exception text.
    failureCode: () => "WORKER_FAILURE",
    process: (job, { signal, assertLease }) =>
      processGitHubPullRequestReviewJob({
        job,
        appId: secrets.githubAppId,
        privateKey: secrets.githubAppPrivateKey,
        publisherLogin: secrets.githubAppLogin,
        signal,
        assertLease,
        analyze: runExactCommitReview
      })
  });
}
```

`runGitHubReviewWorkerOnce` heartbeats the fenced lease while `process` runs and aborts `signal` if ownership is lost. The worker checks `signal` before publishing. `runExactCommitReview` must also observe the supplied signal so a long checkout or analysis stops promptly; the runner never acknowledges or retries after lease loss. The queue serializes processing and publication for the same repository/pull-request/head with a PostgreSQL advisory lock, so distinct deliveries for one head cannot publish concurrently.

### Queue guarantees

- `enqueue` writes the delivery inbox and job payload in one transaction. The delivery primary key plus job unique constraint prevents a duplicate delivery from creating another job.
- `claim` uses `FOR UPDATE SKIP LOCKED` and a lease owner/expiry, so concurrent workers claim different rows. An expired lease can be reclaimed. Queued jobs are eligible only while `attempts < maxAttempts`, and every successful claim increments the attempt counter.
- A queued row whose stored payload fails validation is dead-lettered as `INVALID_JOB` and the same poll continues to the next valid job instead of leaving the malformed row at the head of the queue forever.
- Lease expiry uses `clock_timestamp()`, so a claim delayed by lock contention cannot receive an expiry that has already passed when the transaction commits.
- Each claim receives a unique fencing token. `heartbeat`, `ack` and `retry` must present the `fencingToken` returned by `claim`; stale attempts cannot act on a replacement lease even when they reuse the same worker ID.
- `heartbeat` extends a still-owned lease. `ack` and `retry` are rejected after lease expiry or when another worker owns the lease.
- `runGitHubReviewWorkerOnce` heartbeats during processing, aborts the job signal when ownership is lost, and never acknowledges or retries a reclaimed job.
- `withReviewHeadLock` serializes processing/publication for one repository, pull request and head SHA. Distinct deliveries for the same head run one at a time, so the publisher's duplicate check cannot race with another worker.
- `retry` accepts only a code from the exported `GITHUB_REVIEW_FAILURE_CODES` allowlist, never raw exception text. It reschedules with a host-selected delay or moves the job to `dead_letter` at the attempt limit.
- An expired job at its attempt limit is dead-lettered during the next claim poll.
- `listDeadLetters` supports operator inspection; `requeueDeadLetter` explicitly replays an item and resets its attempt count.
- Completed and dead-letter records are retained; archive/retention policy is a host operations decision.

The adapter is PostgreSQL-specific and depends only on a small structural `PgPoolLike` interface, allowing the host to provide a compatible pool. Apply the migrations before use. The v0.2.4 CI suite runs real integration tests against PostgreSQL 16, including concurrent workers and lease recovery. Production rollout should still validate the exact PostgreSQL version, connection-pool settings and transaction policy used by the deployment. The suite mocks GitHub REST calls and does not submit real reviews.
