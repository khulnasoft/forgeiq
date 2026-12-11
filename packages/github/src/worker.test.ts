import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { CodeReviewResult, GitHubPullRequestSnapshot } from "@forgeiq/contracts";
import type { GitHubInstallationToken } from "./app-auth.js";
import type { GitHubPullRequestWebhookEvent } from "./webhook.js";
import {
  acceptGitHubPullRequestWebhook,
  processGitHubPullRequestReviewJob,
  type GitHubPullRequestReviewJob,
  type ProcessGitHubPullRequestReviewJobOptions
} from "./worker.js";

const secret = "worker-test-secret";
const event: GitHubPullRequestWebhookEvent = {
  event: "pull_request",
  action: "opened",
  deliveryId: "delivery-123",
  installationId: 123,
  repository: {
    owner: "acme",
    name: "sample",
    fullName: "acme/sample",
    htmlUrl: "https://github.com/acme/sample"
  },
  pullRequest: {
    number: 7,
    title: "Improve login flow",
    htmlUrl: "https://github.com/acme/sample/pull/7",
    baseSha: "base-sha",
    headSha: "head-sha",
    draft: false,
    author: "developer"
  }
};

const snapshot: GitHubPullRequestSnapshot = {
  provider: "github",
  repository: {
    owner: "acme",
    name: "sample",
    fullName: "acme/sample",
    htmlUrl: "https://github.com/acme/sample",
    defaultBranch: "main"
  },
  pullRequest: {
    number: 7,
    title: "Improve login flow",
    body: null,
    state: "open",
    draft: false,
    htmlUrl: "https://github.com/acme/sample/pull/7",
    author: "developer",
    base: { ref: "main", sha: "base-sha" },
    head: { ref: "feature/login", sha: "head-sha" }
  },
  files: [{ path: "src/auth.ts", previousPath: null, status: "modified", additions: 1, deletions: 0, changes: 1, patch: "@@ -1,0 +2 @@\n+const secure = true;" }],
  filesTruncated: false
};

const review: CodeReviewResult = {
  schemaVersion: "0.2.1",
  generatedAt: "2026-12-11T00:00:00.000Z",
  repository: { root: "/workspace/sample", name: "sample" },
  git: { base: "base-sha", head: "head-sha" },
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

function signed(body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

function payload(action = "opened") {
  return {
    action,
    installation: { id: 123 },
    repository: {
      name: "sample",
      full_name: "acme/sample",
      html_url: "https://github.com/acme/sample",
      owner: { login: "acme" }
    },
    pull_request: {
      number: 7,
      title: "Improve login flow",
      html_url: "https://github.com/acme/sample/pull/7",
      draft: false,
      user: { login: "developer" },
      base: { ref: "main", sha: "base-sha" },
      head: { ref: "feature/login", sha: "head-sha" }
    }
  };
}

function job(): GitHubPullRequestReviewJob {
  return {
    schemaVersion: "forgeiq.github.pr-review-job.v1",
    deliveryId: "delivery-123",
    acceptedAt: "2026-12-11T00:00:00.000Z",
    event
  };
}

function mockDependencies(pullSnapshot = snapshot) {
  const calls = { token: 0, fetch: 0, analyze: 0, publish: 0 };
  const dependencies = {
    createInstallationToken: async (): Promise<GitHubInstallationToken> => {
      calls.token += 1;
      return { token: "installation-token", expiresAt: "2026-12-11T01:00:00.000Z", permissions: { contents: "read", pull_requests: "write" } };
    },
    fetchPullRequest: async () => {
      calls.fetch += 1;
      return pullSnapshot;
    },
    publishReview: async () => {
      calls.publish += 1;
      return { status: "published" as const, reviewId: 77, headSha: "head-sha", commentsPosted: 0, findingsSkipped: 0 };
    }
  };
  return { calls, dependencies };
}

function baseOptions(
  dependencies: NonNullable<ProcessGitHubPullRequestReviewJobOptions["dependencies"]>,
  overrides: Partial<ProcessGitHubPullRequestReviewJobOptions> = {}
): ProcessGitHubPullRequestReviewJobOptions {
  return {
    job: job(),
    appId: "12345",
    privateKey: "test-private-key",
    publisherLogin: "forgeiq-app[bot]",
    dependencies,
    analyze: async () => {
      return review;
    },
    ...overrides
  };
}

test("verifies, normalizes and durably enqueues actionable deliveries", async () => {
  const rawBody = JSON.stringify(payload());
  const queued: GitHubPullRequestReviewJob[] = [];
  const result = await acceptGitHubPullRequestWebhook({
    rawBody,
    signatureHeader: signed(rawBody),
    eventName: "pull_request",
    deliveryId: "delivery-123",
    webhookSecret: secret,
    now: new Date("2026-12-11T00:00:00.000Z"),
    enqueue: async (jobValue) => {
      queued.push(jobValue);
      return { accepted: true };
    }
  });

  assert.equal(result.status, "queued");
  assert.equal(queued[0]?.deliveryId, "delivery-123");
  assert.equal(queued[0]?.event.pullRequest.headSha, "head-sha");
  assert.equal(queued[0]?.schemaVersion, "forgeiq.github.pr-review-job.v1");
});

test("rejects invalid signatures and malformed JSON before enqueue", async () => {
  let enqueueCount = 0;
  const rawBody = JSON.stringify(payload());
  await assert.rejects(
    acceptGitHubPullRequestWebhook({
      rawBody,
      signatureHeader: "sha256=" + "0".repeat(64),
      eventName: "pull_request",
      deliveryId: "delivery-123",
      webhookSecret: secret,
      enqueue: async () => {
        enqueueCount += 1;
        return { accepted: true };
      }
    }),
    /invalid github webhook signature/i
  );
  await assert.rejects(
    acceptGitHubPullRequestWebhook({
      rawBody: "{bad-json",
      signatureHeader: signed("{bad-json"),
      eventName: "pull_request",
      deliveryId: "delivery-123",
      webhookSecret: secret,
      enqueue: async () => {
        enqueueCount += 1;
        return { accepted: true };
      }
    }),
    /invalid github webhook json/i
  );
  assert.equal(enqueueCount, 0);
});

test("ignores non-review lifecycle actions and returns duplicate delivery status", async () => {
  const closedBody = JSON.stringify(payload("closed"));
  const ignored = await acceptGitHubPullRequestWebhook({
    rawBody: closedBody,
    signatureHeader: signed(closedBody),
    eventName: "pull_request",
    deliveryId: "delivery-closed",
    webhookSecret: secret,
    enqueue: async () => ({ accepted: true })
  });
  assert.equal(ignored.status, "ignored");

  const openBody = JSON.stringify(payload());
  const duplicate = await acceptGitHubPullRequestWebhook({
    rawBody: openBody,
    signatureHeader: signed(openBody),
    eventName: "pull_request",
    deliveryId: "delivery-123",
    webhookSecret: secret,
    enqueue: async () => ({ accepted: false })
  });
  assert.equal(duplicate.status, "duplicate");
});

test("worker analyzes and publishes only the exact event head", async () => {
  const { calls, dependencies } = mockDependencies();
  const result = await processGitHubPullRequestReviewJob(baseOptions(dependencies, {
    analyze: async ({ installationToken }) => {
      calls.analyze += 1;
      assert.equal(installationToken, "installation-token");
      return review;
    }
  }));

  assert.equal(result.status, "completed");
  assert.equal(calls.token, 1);
  assert.equal(calls.fetch, 1);
  assert.equal(calls.analyze, 1);
  assert.equal(calls.publish, 1);
  if (result.status === "completed") assert.equal(result.publication.status, "published");
});

test("stops before any GitHub call when the lease signal is already aborted", async () => {
  const { calls, dependencies } = mockDependencies();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    processGitHubPullRequestReviewJob(baseOptions(dependencies, {
      signal: controller.signal
    })),
    /cancelled/i
  );

  assert.equal(calls.token, 0);
  assert.equal(calls.fetch, 0);
  assert.equal(calls.analyze, 0);
  assert.equal(calls.publish, 0);
});

test("does not publish when the lease is lost after analysis", async () => {
  const { calls, dependencies } = mockDependencies();
  let leaseChecks = 0;

  await assert.rejects(
    processGitHubPullRequestReviewJob(baseOptions(dependencies, {
      analyze: async () => {
        calls.analyze += 1;
        return review;
      },
      assertLease: async () => {
        leaseChecks += 1;
        throw new Error("lease lost");
      }
    })),
    /lease lost/
  );

  assert.equal(calls.analyze, 1);
  assert.equal(leaseChecks, 1);
  assert.equal(calls.publish, 0);
});

test("passes the abort signal to the analyzer", async () => {
  const { dependencies } = mockDependencies();
  const controller = new AbortController();

  const result = await processGitHubPullRequestReviewJob(baseOptions(dependencies, {
    signal: controller.signal,
    analyze: async ({ signal }) => {
      assert.equal(signal, controller.signal);
      return review;
    }
  }));

  assert.equal(result.status, "completed");
});

test("stale webhook jobs are discarded before analysis or publication", async () => {
  const newerSnapshot = {
    ...snapshot,
    pullRequest: { ...snapshot.pullRequest, head: { ...snapshot.pullRequest.head, sha: "new-head" } }
  };
  const { calls, dependencies } = mockDependencies(newerSnapshot);
  const result = await processGitHubPullRequestReviewJob(baseOptions(dependencies, {
    analyze: async () => {
      calls.analyze += 1;
      return review;
    }
  }));

  assert.equal(result.status, "stale");
  assert.equal(calls.analyze, 0);
  assert.equal(calls.publish, 0);
});

test("refuses incomplete file snapshots and analyzer SHA mismatches", async () => {
  const truncated = { ...snapshot, filesTruncated: true };
  const first = mockDependencies(truncated);
  const skipped = await processGitHubPullRequestReviewJob(baseOptions(first.dependencies));
  assert.equal(skipped.status, "skipped");
  assert.equal(first.calls.analyze, 0);

  const second = mockDependencies();
  await assert.rejects(
    processGitHubPullRequestReviewJob(baseOptions(second.dependencies, {
      analyze: async () => ({ ...review, git: { base: "wrong-base", head: "wrong-head" } })
    })),
    /sha mismatch/i
  );
  assert.equal(second.calls.publish, 0);
});

test("rejects jobs whose delivery identity has been altered", async () => {
  const altered = { ...job(), event: { ...event, deliveryId: "other-delivery" } };
  const { dependencies } = mockDependencies();
  await assert.rejects(
    processGitHubPullRequestReviewJob(baseOptions(dependencies, { job: altered })),
    /mismatched/i
  );
});
