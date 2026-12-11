import test from "node:test";
import assert from "node:assert/strict";
import type { GitHubPullRequestReviewJob } from "./worker.js";
import {
  GitHubReviewQueueError,
  PostgresGitHubReviewQueue,
  type PgConnectionLike,
  type PgPoolLike,
  type PgQueryResult
} from "./queue.js";

type QueryCall = { sql: string; values: unknown[] };

class FakePool implements PgPoolLike {
  readonly calls: QueryCall[] = [];
  released = 0;

  constructor(
    private readonly respond: (sql: string, values: unknown[]) => PgQueryResult<Record<string, unknown>>
  ) {}

  async connect(): Promise<PgConnectionLike> {
    return {
      query: async <Row extends Record<string, unknown>>(sql: string, values: unknown[] = []) => {
        this.calls.push({ sql, values });
        return this.respond(sql, values) as PgQueryResult<Row>;
      },
      release: () => {
        this.released += 1;
      }
    };
  }
}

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

function rows<Row extends Record<string, unknown>>(items: Row[] = []): PgQueryResult<Row> {
  return { rows: items, rowCount: items.length };
}

test("enqueues inbox and job atomically and strips unexpected runtime fields", async () => {
  const pool = new FakePool((sql) => {
    if (sql.includes("INSERT INTO forgeiq_github_webhook_deliveries")) {
      return rows([{ delivery_id: "delivery-123" }]);
    }
    if (sql.includes("INSERT INTO forgeiq_github_review_jobs")) return rows([{ id: 1 }]);
    return rows();
  });
  const queue = new PostgresGitHubReviewQueue(pool);
  const unsafe = { ...job(), token: "must-not-be-persisted" } as GitHubPullRequestReviewJob;

  const result = await queue.enqueue(unsafe);

  assert.deepEqual(result, { accepted: true });
  assert.equal(pool.calls[0]?.sql, "BEGIN");
  const insertJob = pool.calls.find((call) => call.sql.includes("INSERT INTO forgeiq_github_review_jobs"));
  assert.ok(insertJob);
  assert.equal(String(insertJob.values[1]).includes("must-not-be-persisted"), false);
  assert.equal(pool.calls.at(-1)?.sql, "COMMIT");
  assert.equal(pool.released, 1);
});

test("returns duplicate without inserting a second job", async () => {
  const pool = new FakePool((sql) => {
    if (sql.includes("INSERT INTO forgeiq_github_webhook_deliveries")) return rows();
    return rows();
  });
  const result = await new PostgresGitHubReviewQueue(pool).enqueue(job());

  assert.deepEqual(result, { accepted: false });
  assert.equal(pool.calls.some((call) => call.sql.includes("INSERT INTO forgeiq_github_review_jobs")), false);
  assert.equal(pool.calls.at(-1)?.sql, "COMMIT");
});

test("rolls back inbox insertion if queue insertion fails", async () => {
  const pool = new FakePool((sql) => {
    if (sql.includes("INSERT INTO forgeiq_github_webhook_deliveries")) return rows([{ delivery_id: "delivery-123" }]);
    if (sql.includes("INSERT INTO forgeiq_github_review_jobs")) throw new Error("database unavailable");
    return rows();
  });

  await assert.rejects(new PostgresGitHubReviewQueue(pool).enqueue(job()), /database unavailable/);
  assert.equal(pool.calls.at(-1)?.sql, "ROLLBACK");
  assert.equal(pool.released, 1);
});

test("claims one job with SKIP LOCKED and returns a validated payload", async () => {
  const pool = new FakePool((sql, values) => {
    if (sql.includes("SELECT id, delivery_id, payload, attempts")) {
      assert.match(sql, /FOR UPDATE SKIP LOCKED/);
      assert.equal(values[0], 5);
      return rows([{
        id: "17",
        delivery_id: "delivery-123",
        payload: job(),
        attempts: 0
      }]);
    }
    if (sql.includes("SET state = 'leased'")) {
      return rows([{
        id: "17",
        delivery_id: "delivery-123",
        payload: job(),
        attempts: 1,
        locked_until: new Date("2026-12-11T00:02:00.000Z")
      }]);
    }
    return rows();
  });

  const claim = await new PostgresGitHubReviewQueue(pool).claim("worker-1");

  assert.ok(claim);
  assert.equal(claim.id, "17");
  assert.equal(claim.attempts, 1);
  assert.equal(claim.job.event.pullRequest.headSha, "head-sha");
  assert.ok(pool.calls.some((call) => call.sql.includes("LEASE_EXHAUSTED")));
  assert.equal(pool.calls.at(-1)?.sql, "COMMIT");
});

test("does not claim when no jobs are available", async () => {
  const pool = new FakePool(() => rows());
  const claim = await new PostgresGitHubReviewQueue(pool).claim("worker-1");

  assert.equal(claim, null);
  assert.equal(pool.calls.at(-1)?.sql, "COMMIT");
});

test("acknowledges only an unexpired lease owned by the caller", async () => {
  const pool = new FakePool((sql) => sql.includes("SET state = 'completed'") ? rows([{ id: "17" }]) : rows());
  const acked = await new PostgresGitHubReviewQueue(pool).ack("17", "worker-1");

  assert.equal(acked, true);
  const update = pool.calls[0];
  assert.ok(update);
  assert.match(update.sql, /locked_by = \$2/);
  assert.match(update.sql, /locked_until > NOW\(\)/);
  assert.deepEqual(update.values, ["17", "worker-1"]);
});

test("retries within the attempt limit and dead-letters exhausted jobs using codes only", async () => {
  const states: Array<"queued" | "dead_letter"> = ["queued", "dead_letter"];
  const pool = new FakePool((sql) => sql.includes("RETURNING state") ? rows([{ state: states.shift() ?? "dead_letter" }]) : rows());
  const queue = new PostgresGitHubReviewQueue(pool);

  assert.equal(await queue.retry("17", "worker-1", "GITHUB_RATE_LIMIT", { maxAttempts: 5, delayMs: 10_000 }), "queued");
  assert.equal(await queue.retry("17", "worker-1", "HTTP_5XX", { maxAttempts: 5, delayMs: 10_000 }), "dead_letter");
  await assert.rejects(queue.retry("17", "worker-1", "secret token=abc"), GitHubReviewQueueError);
});

test("heartbeats active leases and rejects invalid configuration", async () => {
  const pool = new FakePool((sql) => sql.includes("SET locked_until") ? rows([{ id: "17" }]) : rows());
  const queue = new PostgresGitHubReviewQueue(pool);

  assert.equal(await queue.heartbeat("17", "worker-1", 60_000), true);
  await assert.rejects(queue.claim("bad worker id"), /workerId/);
  await assert.rejects(queue.claim("worker-1", { leaseMs: 100 }), /leaseMs/);
  await assert.rejects(queue.listDeadLetters(101), /limit/);
});

test("lists dead letters and allows an explicit replay", async () => {
  const pool = new FakePool((sql) => {
    if (sql.includes("WHERE state = 'dead_letter'")) {
      return rows([{
        id: "17",
        delivery_id: "delivery-123",
        payload: job(),
        attempts: 5,
        last_error_code: "HTTP_5XX",
        dead_lettered_at: new Date("2026-12-11T00:00:00.000Z")
      }]);
    }
    if (sql.includes("attempts = 0")) return rows([{ id: "17" }]);
    return rows();
  });
  const queue = new PostgresGitHubReviewQueue(pool);

  const deadLetters = await queue.listDeadLetters();
  assert.equal(deadLetters[0]?.failureCode, "HTTP_5XX");
  assert.equal(deadLetters[0]?.job.deliveryId, "delivery-123");
  assert.equal(await queue.requeueDeadLetter("17"), true);
});
