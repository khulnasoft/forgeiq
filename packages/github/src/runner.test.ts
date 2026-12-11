import test from "node:test";
import assert from "node:assert/strict";
import type {
  ClaimGitHubReviewJobOptions,
  ClaimedGitHubReviewJob,
  RetryGitHubReviewJobOptions
} from "./queue.js";
import type { GitHubPullRequestReviewJob } from "./worker.js";
import {
  GitHubReviewLeaseLostError,
  runGitHubReviewWorkerOnce,
  type GitHubReviewWorkerQueue
} from "./runner.js";

function job(): GitHubPullRequestReviewJob {
  return {
    schemaVersion: "forgeiq.github.pr-review-job.v1",
    deliveryId: "delivery-123",
    acceptedAt: "2026-12-11T00:00:00.000Z",
    event: {
      event: "pull_request",
      action: "opened",
      deliveryId: "delivery-123",
      installationId: 42,
      repository: {
        owner: "acme",
        name: "sample",
        fullName: "acme/sample",
        htmlUrl: "https://github.com/acme/sample"
      },
      pullRequest: {
        number: 8,
        title: "Add a queue adapter",
        htmlUrl: "https://github.com/acme/sample/pull/8",
        baseSha: "base-sha",
        headSha: "head-sha",
        draft: false,
        author: "developer"
      }
    }
  };
}

function claimed(): ClaimedGitHubReviewJob {
  return {
    id: "17",
    deliveryId: "delivery-123",
    job: job(),
    attempts: 1,
    leaseExpiresAt: "2026-12-11T00:02:00.000Z",
    fencingToken: "claim-token-1",
    leaseToken: "claim-token-1",
    leaseGeneration: "claim-token-1"
  };
}

class FakeQueue implements GitHubReviewWorkerQueue {
  claimed: ClaimedGitHubReviewJob | null = claimed();
  heartbeats = 0;
  acknowledgements: Array<{ id: string; workerId: string; token: string }> = [];
  retries: Array<{ id: string; workerId: string; token: string; code: string }> = [];
  locks = 0;
  heartbeatResult: boolean | (() => boolean) = true;
  ackResult = true;
  retryResult: "queued" | "dead_letter" | "lease_lost" = "queued";

  async claim(
    _workerId: string,
    _options?: ClaimGitHubReviewJobOptions
  ): Promise<ClaimedGitHubReviewJob | null> {
    return this.claimed;
  }

  async ack(id: string, workerId: string, token: string): Promise<boolean> {
    this.acknowledgements.push({ id, workerId, token });
    return this.ackResult;
  }

  async heartbeat(): Promise<boolean> {
    this.heartbeats += 1;
    return typeof this.heartbeatResult === "function"
      ? this.heartbeatResult()
      : this.heartbeatResult;
  }

  async retry(
    id: string,
    workerId: string,
    token: string,
    code: string,
    _options?: RetryGitHubReviewJobOptions
  ): Promise<"queued" | "dead_letter" | "lease_lost"> {
    this.retries.push({ id, workerId, token, code });
    return this.retryResult;
  }

  async withReviewHeadLock<T>(
    _job: GitHubPullRequestReviewJob,
    action: () => Promise<T>
  ): Promise<T> {
    this.locks += 1;
    return action();
  }
}

function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (condition()) {
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        reject(new Error("condition was not met before the timeout"));
      } else {
        setTimeout(check, 5);
      }
    };
    check();
  });
}

test("returns idle without touching the queue when no job is available", async () => {
  const queue = new FakeQueue();
  queue.claimed = null;

  const result = await runGitHubReviewWorkerOnce({
    queue,
    workerId: "worker-1",
    process: async () => "unused"
  });

  assert.deepEqual(result, { status: "idle" });
  assert.equal(queue.heartbeats, 0);
  assert.equal(queue.acknowledgements.length, 0);
});

test("heartbeats the fenced lease while a long job is processing", async () => {
  const queue = new FakeQueue();
  queue.heartbeatResult = true;

  const result = await runGitHubReviewWorkerOnce({
    queue,
    workerId: "worker-1",
    leaseMs: 60_000,
    heartbeatIntervalMs: 5,
    process: async (_job, context) => {
      await waitFor(() => queue.heartbeats >= 2);
      assert.equal(context.signal.aborted, false);
      return "review-result";
    }
  });

  assert.equal(result.status, "completed");
  assert.equal(queue.locks, 1);
  assert.deepEqual(queue.acknowledgements, [{
    id: "17",
    workerId: "worker-1",
    token: "claim-token-1"
  }]);
  assert.equal(queue.retries.length, 0);
});

test("aborts processing and never acknowledges or retries after losing the lease", async () => {
  const queue = new FakeQueue();
  queue.heartbeatResult = () => false;

  let aborted = false;
  await assert.rejects(
    runGitHubReviewWorkerOnce({
      queue,
      workerId: "worker-1",
      leaseMs: 60_000,
      heartbeatIntervalMs: 5,
      process: async (_job, context) => {
        await new Promise<void>((resolve) => {
          if (context.signal.aborted) {
            aborted = true;
            resolve();
            return;
          }
          context.signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          }, { once: true });
        });
        throw context.signal.reason ?? new Error("aborted");
      }
    }),
    GitHubReviewLeaseLostError
  );

  assert.equal(aborted, true);
  assert.equal(queue.acknowledgements.length, 0);
  assert.equal(queue.retries.length, 0);
});

test("rejects an acknowledgement that arrives after the lease was lost", async () => {
  const queue = new FakeQueue();
  queue.ackResult = false;

  await assert.rejects(
    runGitHubReviewWorkerOnce({
      queue,
      workerId: "worker-1",
      process: async () => "review-result"
    }),
    GitHubReviewLeaseLostError
  );
  assert.equal(queue.acknowledgements.length, 1);
  assert.equal(queue.retries.length, 0);
});

test("maps exceptions to a fixed failure code instead of persisting raw error text", async () => {
  const queue = new FakeQueue();
  const secret = "TOKEN_ABC123";

  const result = await runGitHubReviewWorkerOnce({
    queue,
    workerId: "worker-1",
    process: async () => {
      throw new Error("upstream rejected " + secret);
    }
  });

  assert.equal(result.status, "retried");
  assert.deepEqual(queue.retries, [{
    id: "17",
    workerId: "worker-1",
    token: "claim-token-1",
    code: "WORKER_FAILURE"
  }]);
  assert.equal(JSON.stringify(queue.retries).includes(secret), false);
});

test("uses a host-provided failure-code mapper", async () => {
  const queue = new FakeQueue();

  const result = await runGitHubReviewWorkerOnce({
    queue,
    workerId: "worker-1",
    failureCode: () => "GITHUB_RATE_LIMIT",
    process: async () => {
      throw new Error("rate limited");
    }
  });

  assert.equal(result.status, "retried");
  assert.equal(queue.retries[0]?.code, "GITHUB_RATE_LIMIT");
});

test("does not report a retry when the lease was already reclaimed", async () => {
  const queue = new FakeQueue();
  queue.retryResult = "lease_lost";

  await assert.rejects(
    runGitHubReviewWorkerOnce({
      queue,
      workerId: "worker-1",
      process: async () => {
        throw new Error("analysis failed");
      }
    }),
    GitHubReviewLeaseLostError
  );
  assert.equal(queue.retries.length, 1);
  assert.equal(queue.acknowledgements.length, 0);
});
