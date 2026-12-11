import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import type { Pool } from "pg";
import type { CodeReviewResult, GitHubPullRequestSnapshot } from "@forgeiq/contracts";
import type { GitHubInstallationToken } from "./app-auth.js";
import {
  acceptGitHubPullRequestWebhook,
  processGitHubPullRequestReviewJob,
  type GitHubPullRequestReviewJob,
  type GitHubPullRequestReviewWorkerDependencies,
  type ProcessGitHubPullRequestReviewJobResult
} from "./worker.js";
import { PostgresGitHubReviewQueue } from "./queue.js";
import {
  GitHubReviewLeaseLostError,
  runGitHubReviewWorkerOnce
} from "./runner.js";

const databaseUrl = process.env.FORGEIQ_POSTGRES_URL;
let adminPool: Pool | undefined;
let disposableDatabaseName: string | undefined;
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

function quoteIdentifier(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
}

function databaseUrlFor(baseUrl: string, name: string): string {
  const url = new URL(baseUrl);
  url.pathname = "/" + name;
  return url.toString();
}

async function resetTables(): Promise<void> {
  const target = requiredPool();
  const database = disposableDatabaseName;
  if (!database) {
    throw new Error("Refusing to truncate tables outside the disposable integration test database.");
  }
  const current = await target.query<{ current_database: string }>(
    "SELECT current_database() AS current_database"
  );
  if (current.rows[0]?.current_database !== database) {
    throw new Error(
      "Refusing to truncate tables in database " + String(current.rows[0]?.current_database) +
      "; PostgreSQL integration tests must use disposable database " + database + "."
    );
  }
  await target.query(
    "TRUNCATE forgeiq_github_review_jobs, forgeiq_github_webhook_deliveries RESTART IDENTITY CASCADE"
  );
}

async function dropDisposableDatabase(): Promise<void> {
  const database = disposableDatabaseName;
  const admin = adminPool;
  if (!admin) return;
  disposableDatabaseName = undefined;
  adminPool = undefined;
  try {
    if (database) await admin.query("DROP DATABASE IF EXISTS " + quoteIdentifier(database));
  } finally {
    await admin.end();
  }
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
  adminPool = new PostgresPool({ connectionString: databaseUrl, max: 1 });
  const databaseName = "forgeiq_it_" + process.pid + "_" + randomBytes(8).toString("hex");
  try {
    await adminPool.query("CREATE DATABASE " + quoteIdentifier(databaseName));
    disposableDatabaseName = databaseName;
    pool = new PostgresPool({
      connectionString: databaseUrlFor(databaseUrl, databaseName),
      max: 16
    });
    const migrationsDirectory = new URL("../migrations/", import.meta.url);
    const migrationFiles = (await readdir(migrationsDirectory))
      .filter((file) => file.endsWith(".sql"))
      .sort();
    for (const migrationFile of migrationFiles) {
      await pool.query(await readFile(new URL(migrationFile, migrationsDirectory), "utf8"));
    }
    queue = new PostgresGitHubReviewQueue(pool);
    await resetTables();
  } catch (error) {
    try {
      await pool?.end();
    } catch {
      // Preserve the original setup error.
    }
    pool = undefined;
    try {
      await dropDisposableDatabase();
    } catch {
      // Preserve the original setup error.
    }
    throw error;
  }
});

after(async () => {
  try {
    await pool?.end();
  } finally {
    pool = undefined;
    await dropDisposableDatabase();
  }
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
    claimed.map(({ item, workerId }) => adapter.ack(item.id, workerId, item.fencingToken))
  );
  assert.ok(acknowledgements.every(Boolean));
});

integrationTest("dead-letters a malformed payload and claims the next valid job", async () => {
  await resetTables();
  const adapter = requiredQueue();
  const target = requiredPool();
  await target.query(
    "INSERT INTO forgeiq_github_webhook_deliveries (delivery_id) VALUES ($1)",
    ["malformed-payload"]
  );
  await target.query(
    `INSERT INTO forgeiq_github_review_jobs (delivery_id, payload)
     VALUES ($1, $2::jsonb)`,
    ["malformed-payload", JSON.stringify({ schemaVersion: "unsupported" })]
  );
  await adapter.enqueue(reviewJob("valid-after-malformed"));

  const claim = await adapter.claim("malformed-skip-worker");

  assert.ok(claim);
  assert.equal(claim.deliveryId, "valid-after-malformed");
  const malformed = await target.query<{ state: string; last_error_code: string | null }>(
    `SELECT state, last_error_code FROM forgeiq_github_review_jobs WHERE delivery_id = $1`,
    ["malformed-payload"]
  );
  assert.equal(malformed.rows[0]?.state, "dead_letter");
  assert.equal(malformed.rows[0]?.last_error_code, "INVALID_JOB");

  const deadLetters = await adapter.listDeadLetters();
  const deadLetter = deadLetters.find((item) => item.deliveryId === "malformed-payload");
  assert.ok(deadLetter);
  assert.equal(deadLetter.job, null);
  assert.equal(deadLetter.invalidPayload, true);
});

integrationTest("does not claim queued jobs at or above the claim attempt limit", async () => {
  await resetTables();
  const adapter = requiredQueue();
  const target = requiredPool();
  await adapter.enqueue(reviewJob("queued-over-limit"));
  await target.query(
    "UPDATE forgeiq_github_review_jobs SET attempts = 5 WHERE delivery_id = $1",
    ["queued-over-limit"]
  );

  assert.equal(await adapter.claim("over-limit-worker", { maxAttempts: 5 }), null);
  const blocked = await target.query<{ state: string; attempts: number }>(
    "SELECT state, attempts FROM forgeiq_github_review_jobs WHERE delivery_id = $1",
    ["queued-over-limit"]
  );
  assert.equal(blocked.rows[0]?.state, "queued");
  assert.equal(blocked.rows[0]?.attempts, 5);

  await adapter.enqueue(reviewJob("queued-at-limit-minus-one"));
  await target.query(
    "UPDATE forgeiq_github_review_jobs SET attempts = 4 WHERE delivery_id = $1",
    ["queued-at-limit-minus-one"]
  );
  const claim = await adapter.claim("at-limit-worker", { maxAttempts: 5 });
  assert.ok(claim);
  assert.equal(claim.deliveryId, "queued-at-limit-minus-one");
  assert.equal(claim.attempts, 5);
});

integrationTest("recovers an expired lease and rejects the former worker's acknowledgement", async () => {
  await resetTables();
  const adapter = requiredQueue();
  await adapter.enqueue(reviewJob("lease-recovery"));

  const first = await adapter.claim("worker-original", { leaseMs: 60_000 });
  assert.ok(first);
  assert.equal(await adapter.ack(first.id, "worker-not-owner", first.fencingToken), false);

  await requiredPool().query(
    "UPDATE forgeiq_github_review_jobs SET locked_until = NOW() - INTERVAL '1 second' WHERE id = $1",
    [first.id]
  );

  assert.equal(await adapter.ack(first.id, "worker-original", first.fencingToken), false);
  assert.equal(await adapter.heartbeat(first.id, "worker-original", first.fencingToken), false);

  const recovered = await adapter.claim("worker-recovery", { leaseMs: 60_000 });
  assert.ok(recovered);
  assert.equal(recovered.id, first.id);
  assert.equal(recovered.attempts, 2);
  assert.equal(await adapter.ack(recovered.id, "worker-original", first.fencingToken), false);
  assert.equal(await adapter.ack(recovered.id, "worker-recovery", recovered.fencingToken), true);
});

integrationTest("rejects a stale attempt when the same worker reclaims an expired lease", async () => {
  await resetTables();
  const adapter = requiredQueue();
  await adapter.enqueue(reviewJob("same-worker-recovery"));

  const first = await adapter.claim("reused-worker", { leaseMs: 60_000 });
  assert.ok(first);
  await requiredPool().query(
    "UPDATE forgeiq_github_review_jobs SET locked_until = NOW() - INTERVAL '1 second' WHERE id = $1",
    [first.id]
  );

  const replacement = await adapter.claim("reused-worker", { leaseMs: 60_000 });
  assert.ok(replacement);
  assert.equal(replacement.id, first.id);
  assert.notEqual(replacement.fencingToken, first.fencingToken);

  assert.equal(await adapter.heartbeat(first.id, "reused-worker", first.fencingToken), false);
  assert.equal(await adapter.ack(first.id, "reused-worker", first.fencingToken), false);
  assert.equal(await adapter.retry(first.id, "reused-worker", first.fencingToken, "STALE_ATTEMPT", {
    maxAttempts: 5,
    delayMs: 0
  }), "lease_lost");

  assert.equal(await adapter.ack(replacement.id, "reused-worker", replacement.fencingToken), true);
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
  assert.equal(await adapter.ack(replay.id, "worker-replay", replay.fencingToken), true);
});

integrationTest("reschedules transient failures and dead-letters after the attempt ceiling", async () => {
  await resetTables();
  const adapter = requiredQueue();
  await adapter.enqueue(reviewJob("retry-budget"));

  const first = await adapter.claim("retry-worker", { maxAttempts: 2 });
  assert.ok(first);
  assert.equal(await adapter.retry(first.id, "retry-worker", first.fencingToken, "GITHUB_RATE_LIMIT", {
    maxAttempts: 2,
    delayMs: 0
  }), "queued");

  const second = await adapter.claim("retry-worker", { maxAttempts: 2 });
  assert.ok(second);
  assert.equal(second.attempts, 2);
  assert.equal(await adapter.retry(second.id, "retry-worker", second.fencingToken, "GITHUB_RATE_LIMIT", {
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

  const calls = { analyze: 0, publish: 0 };
  const run = await runGitHubReviewWorkerOnce({
    queue: adapter,
    workerId: "e2e-worker",
    process: async (job, lease) => {
      const snapshot = snapshotFor(job);
      const review = reviewFor(job);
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
            headSha: job.event.pullRequest.headSha,
            commentsPosted: 0,
            findingsSkipped: 0
          };
        }
      };

      return processGitHubPullRequestReviewJob({
        job,
        appId: "12345",
        privateKey: "not-used-by-test-token-adapter",
        publisherLogin: "forgeiq-app[bot]",
        dependencies,
        signal: lease.signal,
        assertLease: lease.assertLease,
        analyze: async (input) => {
          assert.equal(input.signal, lease.signal);
          calls.analyze += 1;
          return review;
        }
      });
    }
  });

  assert.equal(run.status, "completed");
  assert.equal((run.result as ProcessGitHubPullRequestReviewJobResult).status, "completed");
  assert.equal(calls.analyze, 1);
  assert.equal(calls.publish, 1);

  const finalState = await requiredPool().query<{ state: string }>(
    "SELECT state FROM forgeiq_github_review_jobs WHERE id = $1",
    [run.claim.id]
  );
  assert.equal(finalState.rows[0]?.state, "completed");
});

integrationTest("serializes distinct deliveries for the same pull-request head", async () => {
  await resetTables();
  const adapter = requiredQueue();
  await Promise.all([
    adapter.enqueue(reviewJob("same-head-delivery-a")),
    adapter.enqueue(reviewJob("same-head-delivery-b"))
  ]);

  let inFlight = 0;
  let maxInFlight = 0;
  const processed: string[] = [];
  const process = async (job: GitHubPullRequestReviewJob, lease: { assertLease(): Promise<void> }) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await lease.assertLease();
      await new Promise((resolve) => setTimeout(resolve, 40));
      processed.push(job.deliveryId);
      return job.deliveryId;
    } finally {
      inFlight -= 1;
    }
  };

  const results = await Promise.all([
    runGitHubReviewWorkerOnce({ queue: adapter, workerId: "same-head-worker-a", process }),
    runGitHubReviewWorkerOnce({ queue: adapter, workerId: "same-head-worker-b", process })
  ]);

  assert.ok(results.every((result) => result.status === "completed"));
  assert.equal(maxInFlight, 1);
  assert.deepEqual(processed.sort(), ["same-head-delivery-a", "same-head-delivery-b"]);
});

integrationTest("aborts a long review after lease loss without retrying the reclaimed job", async () => {
  await resetTables();
  const adapter = requiredQueue();
  await adapter.enqueue(reviewJob("long-review-lease-loss"));

  let observedAbort = false;
  await assert.rejects(
    runGitHubReviewWorkerOnce({
      queue: adapter,
      workerId: "long-review-worker",
      leaseMs: 1_000,
      heartbeatIntervalMs: 25,
      process: async (_job, lease) => {
        await requiredPool().query(
          "UPDATE forgeiq_github_review_jobs SET locked_until = NOW() - INTERVAL '1 second'"
        );
        await new Promise<void>((resolve) => {
          if (lease.signal.aborted) {
            observedAbort = true;
            resolve();
            return;
          }
          lease.signal.addEventListener("abort", () => {
            observedAbort = true;
            resolve();
          }, { once: true });
        });
        throw lease.signal.reason ?? new Error("lease cancelled");
      }
    }),
    GitHubReviewLeaseLostError
  );

  assert.equal(observedAbort, true);
  const row = await requiredPool().query<{
    state: string;
    attempts: number;
    last_error_code: string | null;
  }>(
    "SELECT state, attempts, last_error_code FROM forgeiq_github_review_jobs WHERE delivery_id = $1",
    ["long-review-lease-loss"]
  );
  assert.equal(row.rows[0]?.state, "leased");
  assert.equal(row.rows[0]?.attempts, 1);
  assert.equal(row.rows[0]?.last_error_code, null);
});
