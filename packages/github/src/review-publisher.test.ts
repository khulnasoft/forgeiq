import test from "node:test";
import assert from "node:assert/strict";
import type { CodeReviewResult, GitHubPullRequestSnapshot, ReviewFinding } from "@forgeiq/contracts";
import {
  mapReviewFindingsToGitHubComments,
  publishGitHubPullRequestReview,
  type GitHubReviewFetch
} from "./review-publisher.js";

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
  files: [{
    path: "src/auth.ts",
    previousPath: null,
    status: "modified",
    additions: 2,
    deletions: 1,
    changes: 3,
    patch: [
      "@@ -1,3 +1,4 @@",
      " const keep = true;",
      "-const old = false;",
      "+const changed = true;",
      "+function secure() {}"
    ].join("\n")
  }],
  filesTruncated: false
};

function finding(path: string, line: number): ReviewFinding {
  return {
    id: "finding-" + line,
    fingerprint: "fingerprint-" + path + "-" + line,
    ruleId: "security.test",
    title: "Validate the input",
    message: "The new input is used without validation.",
    severity: "high",
    confidence: 0.92,
    category: "security",
    path,
    startLine: line,
    endLine: line,
    evidence: "const changed = true;",
    recommendation: "Validate the value before use.",
    source: "static"
  };
}

function reviewResult(findings: ReviewFinding[]): CodeReviewResult {
  const findingsBySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const item of findings) findingsBySeverity[item.severity] += 1;
  return {
    schemaVersion: "0.2.1",
    generatedAt: "2026-12-11T00:00:00.000Z",
    repository: { root: "/workspace/sample", name: "sample" },
    git: { base: "base-sha", head: "head-sha" },
    summary: {
      filesReviewed: 1,
      filesSkipped: 0,
      findings: findings.length,
      findingsBySeverity,
      staticFindings: findings.filter((item) => item.source === "static").length,
      aiFindings: findings.filter((item) => item.source === "ai").length,
      changedFilesWithoutTestCandidates: 0
    },
    findings,
    modelUsage: null,
    warnings: []
  };
}

function response(value: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => value };
}

function livePull(headSha = "head-sha") {
  return { state: "open", draft: false, head: { sha: headSha } };
}

test("maps added lines whose source text begins with plus signs", () => {
  const file = snapshot.files[0];
  assert.ok(file);
  const plusPlusSnapshot = {
    ...snapshot,
    files: [{ ...file, patch: file.patch + "\n+++const increment = 1;" }]
  };
  const mapped = mapReviewFindingsToGitHubComments(plusPlusSnapshot, reviewResult([finding("src/auth.ts", 4)]));
  assert.equal(mapped.comments.length, 1);
  assert.equal(mapped.comments[0]?.line, 4);
  assert.equal(mapped.findingsSkipped, 0);
});

test("maps review findings only to added lines on the RIGHT side", () => {
  const result = reviewResult([
    finding("src/auth.ts", 2),
    finding("src/auth.ts", 4),
    finding("src/missing.ts", 2)
  ]);
  const mapped = mapReviewFindingsToGitHubComments(snapshot, result);

  assert.equal(mapped.comments.length, 1);
  assert.equal(mapped.findingsSkipped, 2);
  assert.equal(mapped.comments[0]?.path, "src/auth.ts");
  assert.equal(mapped.comments[0]?.line, 2);
  assert.equal(mapped.comments[0]?.side, "RIGHT");
  assert.match(mapped.comments[0]?.body ?? "", /HIGH · security · 92% confidence/);
});

test("publishes one COMMENT review at the exact PR head and never auto-approves", async () => {
  const calls: Array<{ url: string; method: string; body?: string | undefined }> = [];
  const fakeFetch: GitHubReviewFetch = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    if (init.method === "POST") return response({ id: 77 });
    if (url.includes("/reviews?")) return response([]);
    return response(livePull());
  };

  const published = await publishGitHubPullRequestReview({
    snapshot,
    result: reviewResult([finding("src/auth.ts", 2)]),
    token: "installation-token",
    publisherLogin: "forgeiq-app[bot]",
    fetch: fakeFetch
  });

  assert.equal(published.status, "published");
  if (published.status !== "published") return;
  assert.equal(published.reviewId, 77);
  assert.equal(published.commentsPosted, 1);
  const post = calls.find((call) => call.method === "POST");
  assert.ok(post);
  const body = JSON.parse(post.body ?? "{}") as {
    commit_id: string;
    event: string;
    body: string;
    comments: Array<{ path: string; line: number; side: string }>;
  };
  assert.equal(body.commit_id, "head-sha");
  assert.equal(body.event, "COMMENT");
  assert.match(body.body, /forgeiq:v0.2.2 head:head-sha/);
  assert.equal(body.comments[0]?.path, "src/auth.ts");
  assert.equal(body.comments[0]?.line, 2);
  assert.equal(body.comments[0]?.side, "RIGHT");
});

test("skips an event when the PR head has advanced before review", async () => {
  let postCount = 0;
  const fakeFetch: GitHubReviewFetch = async (_url, init) => {
    if (init.method === "POST") postCount += 1;
    return response(livePull("new-head-sha"));
  };

  const result = await publishGitHubPullRequestReview({
    snapshot,
    result: reviewResult([finding("src/auth.ts", 2)]),
    token: "installation-token",
    publisherLogin: "forgeiq-app[bot]",
    fetch: fakeFetch
  });

  assert.deepEqual(result, {
    status: "stale",
    headSha: "head-sha",
    currentHeadSha: "new-head-sha"
  });
  assert.equal(postCount, 0);
});

test("does not treat another GitHub user's review as a ForgeIQ duplicate", async () => {
  let postCount = 0;
  const fakeFetch: GitHubReviewFetch = async (url, init) => {
    if (init.method === "POST") {
      postCount += 1;
      return response({ id: 99 });
    }
    if (url.includes("/reviews?")) {
      return response([{
        id: 77,
        commit_id: "head-sha",
        body: "<!-- forgeiq:v0.2.2 head:head-sha --> review by another app",
        user: { login: "someone-else" }
      }]);
    }
    return response(livePull());
  };

  const result = await publishGitHubPullRequestReview({
    snapshot,
    result: reviewResult([]),
    token: "installation-token",
    publisherLogin: "forgeiq-app[bot]",
    fetch: fakeFetch
  });

  assert.equal(result.status, "published");
  assert.equal(postCount, 1);
});

test("does not post a duplicate review for the same PR head SHA", async () => {
  let postCount = 0;
  const fakeFetch: GitHubReviewFetch = async (url, init) => {
    if (init.method === "POST") {
      postCount += 1;
      return response({ id: 99 });
    }
    if (url.includes("/reviews?")) {
      return response([{
        id: 77,
        commit_id: "head-sha",
        body: "<!-- forgeiq:v0.2.2 head:head-sha --> prior review",
        user: { login: "forgeiq-app[bot]" }
      }]);
    }
    return response(livePull());
  };

  const result = await publishGitHubPullRequestReview({
    snapshot,
    result: reviewResult([finding("src/auth.ts", 2)]),
    token: "installation-token",
    publisherLogin: "forgeiq-app[bot]",
    fetch: fakeFetch
  });

  assert.deepEqual(result, {
    status: "duplicate",
    reviewId: 77,
    headSha: "head-sha",
    commentsPosted: 0,
    findingsSkipped: 0
  });
  assert.equal(postCount, 0);
});

test("does not publish reviews for draft or closed pull requests", async () => {
  let requestCount = 0;
  const fakeFetch: GitHubReviewFetch = async () => {
    requestCount += 1;
    return response(livePull());
  };

  const draft = await publishGitHubPullRequestReview({
    snapshot: { ...snapshot, pullRequest: { ...snapshot.pullRequest, draft: true } },
    result: reviewResult([]),
    token: "installation-token",
    publisherLogin: "forgeiq-app[bot]",
    fetch: fakeFetch
  });
  const closed = await publishGitHubPullRequestReview({
    snapshot: { ...snapshot, pullRequest: { ...snapshot.pullRequest, state: "closed" } },
    result: reviewResult([]),
    token: "installation-token",
    publisherLogin: "forgeiq-app[bot]",
    fetch: fakeFetch
  });

  assert.equal(draft.status, "draft");
  assert.equal(closed.status, "closed");
  assert.equal(requestCount, 0);
});

test("REQUEST_CHANGES is opt-in and requires at least one finding", async () => {
  const fetchImpl: GitHubReviewFetch = async () => response(livePull());
  await assert.rejects(
    publishGitHubPullRequestReview({
      snapshot,
      result: reviewResult([]),
      token: "installation-token",
      publisherLogin: "forgeiq-app[bot]",
      event: "REQUEST_CHANGES",
      fetch: fetchImpl
    }),
    /requires at least one validated finding/i
  );
});

test("rejects unsafe owner, token, API URL and comment limits", async () => {
  await assert.rejects(
    publishGitHubPullRequestReview({
      snapshot: { ...snapshot, repository: { ...snapshot.repository, owner: "../acme" } },
      result: reviewResult([]),
      token: "t",
      publisherLogin: "forgeiq-app[bot]",
      fetch: async () => response(livePull())
    }),
    /invalid github owner/i
  );
  await assert.rejects(
    publishGitHubPullRequestReview({
      snapshot,
      result: reviewResult([]),
      token: " ",
      publisherLogin: "forgeiq-app[bot]",
      fetch: async () => response(livePull())
    }),
    /access token/i
  );
  await assert.rejects(
    publishGitHubPullRequestReview({
      snapshot,
      result: reviewResult([]),
      token: "t",
      publisherLogin: "forgeiq-app[bot]",
      apiBaseUrl: "http://localhost",
      fetch: async () => response(livePull())
    }),
    /https/i
  );
  assert.throws(
    () => mapReviewFindingsToGitHubComments(snapshot, reviewResult([]), { maxComments: 101 }),
    /between 1 and 100/i
  );
  await assert.rejects(
    publishGitHubPullRequestReview({
      snapshot,
      result: reviewResult([]),
      token: "installation-token",
      publisherLogin: "invalid login",
      fetch: async () => response(livePull())
    }),
    /publisher login/i
  );
});


test("preserves the successful submission receipt when the final head read fails", async () => {
  let pullReads = 0;
  let postCount = 0;
  const fakeFetch: GitHubReviewFetch = async (url, init) => {
    if (init.method === "POST") {
      postCount += 1;
      return response({ id: 1234 });
    }
    if (url.includes("/reviews?")) return response([]);
    pullReads += 1;
    if (pullReads === 3) throw new Error("temporary GitHub read failure");
    return response(livePull());
  };

  const result = await publishGitHubPullRequestReview({
    snapshot,
    result: reviewResult([]),
    token: "installation-token",
    publisherLogin: "forgeiq-app[bot]",
    fetch: fakeFetch
  });

  assert.deepEqual(result, {
    status: "published_freshness_unknown",
    reviewId: 1234,
    headSha: "head-sha",
    commentsPosted: 0,
    findingsSkipped: 0
  });
  assert.equal(postCount, 1);
});

test("reports when the PR head advances during review submission", async () => {
  let pullReads = 0;
  const fakeFetch: GitHubReviewFetch = async (url, init) => {
    if (init.method === "POST") return response({ id: 88 });
    if (url.includes("/reviews?")) return response([]);
    pullReads += 1;
    return response(livePull(pullReads >= 3 ? "next-head-sha" : "head-sha"));
  };

  const result = await publishGitHubPullRequestReview({
    snapshot,
    result: reviewResult([finding("src/auth.ts", 2)]),
    token: "installation-token",
    publisherLogin: "forgeiq-app[bot]",
    fetch: fakeFetch
  });

  assert.deepEqual(result, {
    status: "published_stale",
    reviewId: 88,
    headSha: "head-sha",
    currentHeadSha: "next-head-sha",
    commentsPosted: 1,
    findingsSkipped: 0
  });
});
