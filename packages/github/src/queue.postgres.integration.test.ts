import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import type { CodeReviewResult, GitHubPullRequestSnapshot } from "@forgeiq/contracts";
import type { GitHubInstallationToken } from "./app-auth.js";
import {
  acceptGitHubPullRequestWebhook,
  processGitHubPullRequestReviewJob,
  type GitHubPullRequestReviewJob,
  type GitHubPullRequestReviewWorkerDependencies
} from "./worker.js";
import { PostgresGitHubReviewQueue } from "./queue.js";

const databaseUrl = process.env.FORGEIQ_POSTGRES_URL;
let pool: Pool | undefined;
let queue: PostgresGitHubReviewQueue | undefined;
const webhookSecret = "forgeiq-postgres-integration-secret";

function requiredPool(): Pool {
  if (!pool) throw new Error("FORGEIQ_POSTGRES_URL must be configured to run PostgreSQL integration tests.");
  return pool;
}

function requiredQueue(): PostgresGitHubReviewQueue {
  if (!queue) throw new Error("PostgreSQL review queue is not initialized.");
  return queue;
}

async function resetTables(): Promise<void> {
  await requiredPool().query(
    "TRUNCATE forgeiq_github_review_jobs, forgeiq_github_webhook_deliveries RESTART IDENTITY CASCADE"
  );
}

function reviewJob(deliveryId: string): GitHubPullRequestReviewJob {
  return {
    schemaVersion: "forgeiq.github.pr-review-job.v1",
    deliveryId,
    acceptedAt: new Date().toISOString(),
    event: {
      event: "pull_request",
      action: "opened",
      deliveryId,
      installationId: 42,
      repository: {
        owner: "acme",
        name: "sample",
        fullName: "acme/sample",
        htmlUrl: "https://github.com/acme/sample"
      },
      pullRequest: {
        number: 8,
        title: "Exercise the durable queue",
        htmlUrl: "https://github.com/acme/sample/pull/8",
        baseSha: "base-sha",
        headSha: "head-sha",
        draft: false,
        author: "developer"
      }
    }
  };
}

function webhookPayload(deliveryId: string) {
  const job = reviewJob(deliveryId);
  return {
    action: "opened",
    installation: { id: job.event.installationId },
    repository: {
      name: job.event.repository.name,
      full_name: job.event.repository.fullName,
      html_url: job.event.repository.htmlUrl,
      owner: { login: job.event.repository.owner }
    },
    pull_request: {
      number: job.event.pullRequest.number,
      title: job.event.pullRequest.title,
      html_url: job.event.pullRequest.htmlUrl,
      draft: false,
      user: { login: job.event.pullRequest.author },
      base: { ref: "main", sha: job.event.pullRequest.baseSha },
      head: { ref: "feature/queue", sha: job.event.pullRequest.headSha }
    }
  };
}

function sign(rawBody: string): string {
  return "sha256=" + createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
}

function snapshotFor(delivery: GitHubPullRequestReviewJob): GitHubPullRequestSnapshot {
  return {
    provider: "github",
    repository: {
      owner: delivery.event.repository.owner,
      name: delivery.event.repository.name,
      fullName: delivery.event.repository.fullName,
      htmlUrl: delivery.event.repository.htmlUrl,
      defaultBranch: "main"
    },
    pullRequest: {
      number: delivery.event.pullRequest.number,
      title: delivery.event.pullRequest.title,
      body: null,
      state: "open",
      draft: false,
      htmlUrl: delivery.event.pullRequest.htmlUrl,
      author: delivery.event.pullRequest.author,
      base: { ref: "main", sha: delivery.event.pullRequest.baseSha },
      head: { ref: "feature/queue", sha: delivery.event.pullRequest.headSha }
    },
    files: [{
      path: "src/auth.ts",
      previousPath: null,
      status: "modified",
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: "@@ -1,0 +2 @@\n+export const authenticated = true;"
    }],
    filesTruncated: false
  };
}

function reviewFor(delivery: GitHubPullRequestReviewJob): CodeReviewResult {
  return {
    schemaVersion: "0.2.1",
    generatedAt: new Date().toISOString(),
    repository: { root: "/workspace/sample", name: "sample" },
    git: {
      base: delivery.event.pullRequest.baseSha,
      head: delivery.event.pullRequest.headSha
    },
    summary: {
      filesReviewed: 1,
      filesSkipped: 0,
      findings: 0,
      findingsBySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      staticFindings: 0,
      aiFindings: 0,
      changedFilesWithoutTestCandidates: 0
    },
    findings: [],
    modelUsage: null,
    warnings: []
  };
}

before(async () => {
  if (!databaseUrl) return;
  const { Pool: PostgresPool } = await import("pg");
  pool = new PostgresPool({ connectionString: databaseUrl, max: 16 });
  const migration = await readFile(
    new URL("../migrations/001_github_review_queue.sql", import.meta.url),
    "utf8"
  );
  await pool.query(migration);
  queue = new PostgresGitHubReviewQueue(pool);
  await resetTables();
});

after(async () => {
  await pool?.end();
});

const integrationTest = (name: string, run: () => Promise<void>) => {
  test(name, { skip: !databaseUrl }, run);
};

integrationTest("persists webhook inbox and job atomically under concurrent duplicate deliveries", async () => {
  await resetTables();
  const adapter = requiredQueue();
  const delivery = reviewJob("concurrent-duplicate");
  const results = await Promise.all(Array.from({ length: 24 }, () => adapter.enqueue(delivery)));

  assert.equal(results.filter((item) => item.accepted).length, 1);
  const count = await requiredPool().query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM forgeiq_github_review_jobs WHERE delivery_id = $1",
    [delivery.deliveryId]
  );
  assert.equal(count.rows[0]?.count, "1");

  const inboxCount = await requiredPool().query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM forgeiq_github_webhook_deliveries WHERE delivery_id = $1",
    [delivery.deliveryId]
  );
  assert.equal(inboxCount.rows[0]?.count, "1");
});

integrationTest("allows multiple real PostgreSQL workers to claim distinct jobs concurrently", async () => {
  await resetTables();
  const adapter = requiredQueue();
  const total = 16;
  await Promise.all(
    Array.from({ length: total }, (_, index) => adapter.enqueue(reviewJob("parallel-" + index)))
  );

  const claims = await Promise.all(
    Array.from({ length: total }, (_, index) => adapter.claim("parallel-worker-" + index))
  );
  const claimed = claims.flatMap((item, index) => item
    ? [{ item, workerId: "parallel-worker-" + index }]
    : []);

  assert.equal(claimed.length, total);
  assert.equal(new Set(claimed.map(({ item }) => item.id)).size, total);
  assert.equal(new Set(claimed.map(({ item }) => item.deliveryId)).size, total);

  const acknowledgements = await Promise.all(
    claimed.map(({ item, workerId }) => adapter.ack(item.id, workerId))
  );
  assert.ok(acknowledgements.every(Boolean));
});

integrationTest("recovers an expired lease and rejects the former worker's acknowledgement", async () => {
  await resetTables();
  const adapter = requiredQueue();
  await adapter.enqueue(reviewJob("lease-recovery"));

  const first = await adapter.claim("worker-original", { leaseMs: 60_000 });
  assert.ok(first);
  assert.equal(await adapter.ack(first.id, "worker-not-owner"), false);

  await requiredPool().query(
    "UPDATE forgeiq_github_review_jobs SET locked_until = NOW() - INTERVAL '1 second' WHERE id = $1",
    [first.id]
  );

  assert.equal(await adapter.ack(first.id, "worker-original"), false);
  assert.equal(await adapter.heartbeat(first.id, "worker-original"), false);

  const recovered = await adapter.claim("worker-recovery", { leaseMs: 60_000 });
  assert.ok(recovered);
  assert.equal(recovered.id, first.id);
  assert.equal(recovered.attempts, 2);
  assert.equal(await adapter.ack(recovered.id, "worker-original"), false);
  assert.equal(await adapter.ack(recovered.id, "worker-recovery"), true);
});

integrationTest("dead-letters expired exhausted leases and supports operator replay", async () => {
  await resetTables();
  const adapter = requiredQueue();
  await adapter.enqueue(reviewJob("exhausted-lease"));

  const first = await adapter.claim("worker-limited", { leaseMs: 60_000, maxAttempts: 1 });
  assert.ok(first);
  await requiredPool().query(
    "UPDATE forgeiq_github_review_jobs SET locked_until = NOW() - INTERVAL '1 second' WHERE id = $1",
    [first.id]
  );

  assert.equal(await adapter.claim("worker-limited", { maxAttempts: 1 }), null);
  const deadLetters = await adapter.listDeadLetters();
  assert.equal(deadLetters.length, 1);
  assert.equal(deadLetters[0]?.failureCode, "LEASE_EXHAUSTED");

  assert.equal(await adapter.requeueDeadLetter(first.id), true);
  const replay = await adapter.claim("worker-replay", { maxAttempts: 1 });
  assert.ok(replay);
  assert.equal(replay.attempts, 1);
  assert.equal(await adapter.ack(replay.id, "worker-replay"), true);
});


integrationTest("reschedules transient failures and dead-letters after the attempt ceiling", async () => {
  await resetTables();
  const adapter = requiredQueue();
  await adapter.enqueue(reviewJob("retry-budget"));

  const first = await adapter.claim("retry-worker", { maxAttempts: 2 });
  assert.ok(first);
  assert.equal(await adapter.retry(first.id, "retry-worker", "GITHUB_RATE_LIMIT", {
    maxAttempts: 2,
    delayMs: 0
  }), "queued");

  const second = await adapter.claim("retry-worker", { maxAttempts: 2 });
  assert.ok(second);
  assert.equal(second.attempts, 2);
  assert.equal(await adapter.retry(second.id, "retry-worker", "GITHUB_RATE_LIMIT", {
    maxAttempts: 2,
    delayMs: 0
  }), "dead_letter");

  const deadLetters = await adapter.listDeadLetters();
  assert.equal(deadLetters.length, 1);
  assert.equal(deadLetters[0]?.failureCode, "GITHUB_RATE_LIMIT");
});

integrationTest("runs a signed webhook through PostgreSQL queue, review worker and publication acknowledgement", async () => {
  await resetTables();
  const adapter = requiredQueue();
  const deliveryId = "webhook-to-review";
  const rawBody = JSON.stringify(webhookPayload(deliveryId));

  const accepted = await acceptGitHubPullRequestWebhook({
    rawBody,
    signatureHeader: sign(rawBody),
    eventName: "pull_request",
    deliveryId,
    webhookSecret,
    enqueue: (job) => adapter.enqueue(job)
  });
  assert.equal(accepted.status, "queued");

  const duplicate = await acceptGitHubPullRequestWebhook({
    rawBody,
    signatureHeader: sign(rawBody),
    eventName: "pull_request",
    deliveryId,
    webhookSecret,
    enqueue: (job) => adapter.enqueue(job)
  });
  assert.equal(duplicate.status, "duplicate");

  const claim = await adapter.claim("e2e-worker");
  assert.ok(claim);
  const snapshot = snapshotFor(claim.job);
  const review = reviewFor(claim.job);
  const calls = { analyze: 0, publish: 0 };
  const dependencies: GitHubPullRequestReviewWorkerDependencies = {
    createInstallationToken: async (): Promise<GitHubInstallationToken> => ({
      token: "ephemeral-installation-token",
      expiresAt: "2026-12-11T01:00:00.000Z",
      permissions: { contents: "read", pull_requests: "write" }
    }),
    fetchPullRequest: async () => snapshot,
    publishReview: async () => {
      calls.publish += 1;
      return {
        status: "published",
        reviewId: 7001,
        headSha: claim.job.event.pullRequest.headSha,
        commentsPosted: 0,
        findingsSkipped: 0
      };
    }
  };

  const processed = await processGitHubPullRequestReviewJob({
    job: claim.job,
    appId: "12345",
    privateKey: "not-used-by-test-token-adapter",
    publisherLogin: "forgeiq-app[bot]",
    dependencies,
    analyze: async () => {
      calls.analyze += 1;
      return review;
    }
  });

  assert.equal(processed.status, "completed");
  assert.equal(calls.analyze, 1);
  assert.equal(calls.publish, 1);
  assert.equal(await adapter.ack(claim.id, "e2e-worker"), true);

  const finalState = await requiredPool().query<{ state: string }>(
    "SELECT state FROM forgeiq_github_review_jobs WHERE id = $1",
    [claim.id]
  );
  assert.equal(finalState.rows[0]?.state, "completed");
});
