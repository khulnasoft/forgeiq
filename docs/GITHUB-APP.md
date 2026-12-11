# GitHub App Integration Contract

This document describes how a host service should use the `@forgeiq/github` package. ForgeIQ provides cryptographic and REST building blocks, a queue-worker orchestration runner and an optional PostgreSQL queue adapter; it does not ship a hosted webhook server or provision a database.

## App configuration

Create a GitHub App and configure a webhook secret. Grant only the repository permissions needed for the review workflow:

- Metadata: read.
- Contents: read.
- Pull requests: read, for PR metadata and file patches.
- Pull requests: write, for publishing review comments.

Subscribe to the `pull_request` event. The review worker queues `opened`, `synchronize`, `reopened` and `ready_for_review`. Other actions are normalized but not queued by the default intake.

Store the App ID, private key and webhook secret in a secret manager. Do not put these values in repository configuration, job payloads, index snapshots, logs or PR report output.

## Webhook intake and durable delivery

1. Read the exact raw HTTP request body as bytes. Do not parse and re-serialize it before signature verification.
2. Read `x-hub-signature-256`, `x-github-event` and `x-github-delivery`.
3. Call `acceptGitHubPullRequestWebhook({ rawBody, signatureHeader, eventName, deliveryId, webhookSecret, enqueue })`.
4. The intake helper verifies the HMAC before parsing, normalizes the event, and passes only supported review actions to `enqueue`.
5. Implement `enqueue` using a durable unique constraint on the GitHub delivery ID. Prefer one database transaction that writes the inbox/deduplication row and an outbox job. Return `{ accepted: false }` for an already-recorded delivery.
6. Acknowledge the webhook only after the transaction has committed. If persistence fails, return a retryable HTTP error so GitHub can redeliver it.

The queue job stores the normalized event and delivery ID only. Do not put the App private key or installation token in the message. v0.2.3 includes `PostgresGitHubReviewQueue`; apply `packages/github/migrations/001_github_review_queue.sql` and `packages/github/migrations/002_github_review_queue_fencing.sql`, then pass `enqueue: (job) => queue.enqueue(job)` to the webhook intake helper. The adapter stores the delivery inbox row and job atomically.

## Worker integration

Use `runGitHubReviewWorkerOnce` as the durable queue consumer. It claims a fenced lease, heartbeats while the review runs, aborts work if ownership is lost, serializes by pull-request head, and acknowledges or retries with the fencing token from that specific claim:

```ts
import {
  processGitHubPullRequestReviewJob,
  runGitHubReviewWorkerOnce
} from "@forgeiq/github";

const run = await runGitHubReviewWorkerOnce({
  queue,
  workerId: process.env.WORKER_ID ?? "forgeiq-worker-1",
  leaseMs: 120_000,
  retryDelayMs: 30_000,
  process: (job, { signal, assertLease }) => processGitHubPullRequestReviewJob({
    job,
    appId: secrets.githubAppId,
    privateKey: secrets.githubAppPrivateKey,
    publisherLogin: secrets.githubAppLogin,
    signal,
    assertLease,
    analyze: async ({ snapshot, installationToken, signal }) => {
      // Check out snapshot.pullRequest.head.sha in a clean isolated workspace.
      // Build the repository index and change set, then run the normal ForgeIQ reviewer.
      // Never execute untrusted PR package lifecycle scripts during source inspection.
      // Honor `signal` so lease loss stops long-running work before publication.
      return runForgeIQReview({
        snapshot,
        installationToken,
        exactBaseSha: snapshot.pullRequest.base.sha,
        exactHeadSha: snapshot.pullRequest.head.sha,
        signal
      });
    }
  })
});
```

The runner returns `idle`, `completed` or `retried`. It does not acknowledge or retry after lease loss; the reclaimed job remains owned by the replacement worker.

Set `publisherLogin` to the GitHub bot login that appears as the author of ForgeIQ reviews. The publisher uses it with the head-SHA marker to distinguish its own previous reviews from reviews written by other users or Apps; it does not call `GET /user`.

The `analyze` callback is the host's integration point for isolated checkout and the existing reviewer. It must return a `CodeReviewResult` whose `git.base` and `git.head` exactly match the supplied snapshot. The worker rejects mismatched results before publishing. Installation tokens are short-lived and passed to the callback in memory; do not persist them to the queue.

If the host needs to construct credentials itself, `createGitHubInstallationToken` can be called directly and its token supplied only to the in-process checkout/review step. The worker uses this helper by default.

## Queue reliability contract

The `PostgresGitHubReviewQueue` adapter provides durable enqueue/deduplication, atomic row-lock claims with `SKIP LOCKED`, expiring leases, per-claim fencing tokens, heartbeats, per-head serialization, bounded retry, dead-letter listing and explicit replay. Apply its SQL migrations first. v0.2.4 runs real PostgreSQL 16 integration tests for concurrent claims, expired leases, same-head serialization, dead-letter replay and webhook-to-worker orchestration. The host is still responsible for worker polling/supervision and retry delay policy.

Use `runGitHubReviewWorkerOnce` for the worker loop. It heartbeats the fenced lease while processing, aborts the job signal if ownership is lost, and skips acknowledgement/retry for a reclaimed job. The `analyze` callback must observe the supplied `AbortSignal` for long-running work. The queue serializes processing and publication by repository/pull-request/head so distinct deliveries cannot publish duplicate reviews concurrently.

The host queue must provide:
- Durable enqueue with unique delivery IDs.
- Atomic claim/lease semantics so concurrent consumers do not process the same job simultaneously.
- Per-claim fencing tokens for every lease mutation.
- Heartbeats during processing with cancellation when ownership is lost.
- Per-pull-request-head serialization for processing and publication.
- Bounded retry with backoff for transient GitHub/network failures using only fixed failure codes.
- Dead-lettering and operator visibility after retry exhaustion.
- Acknowledgement of terminal outcomes: ignored, closed, draft, stale and truncated-file skip.
- No acknowledgement when the worker throws before completing; retry according to the queue policy.

The review publisher independently checks the current PR head before submitting, but host queue idempotency and per-head serialization remain mandatory for concurrent jobs and retries. If the review POST succeeds but the subsequent freshness read fails, the publisher returns `published_freshness_unknown` with the review ID rather than implying that submission failed.

## Security requirements

- Use a secret manager and rotate App private keys and webhook secrets.
- Enforce installation/repository tenant boundaries before processing.
- Keep App private keys and tokens out of logs and durable job payloads.
- Check out the exact head SHA in a disposable workspace. Never execute PR code to produce a static source index.
- Keep automated reviews advisory by default. ForgeIQ does not approve or merge PRs.

## Scope boundary

This package supplies the intake and worker orchestration logic plus an optional PostgreSQL inbox/queue adapter (`PostgresGitHubReviewQueue`) and its migrations. It does not provision the database, deploy the application, host an HTTP server, or supervise worker processes. Database provisioning and migrations, connection-pool sizing, an operational outbox/retention policy, the isolated checkout sandbox, observability stack and live GitHub App deployment remain host responsibilities. Hosts that use a different queue backend must implement the equivalent durable-intake and fenced-lease contract.
