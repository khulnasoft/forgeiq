import { randomUUID } from "node:crypto";
import type { GitHubPullRequestReviewJob } from "./worker.js";

export interface PgQueryResult<Row extends Record<string, unknown> = Record<string, unknown>> {
  rows: Row[];
  rowCount: number | null;
}

/** Minimal structural contract compatible with PostgreSQL pool clients such as node-postgres. */
export interface PgConnectionLike {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<PgQueryResult<Row>>;
  release(): void;
}

export interface PgPoolLike {
  connect(): Promise<PgConnectionLike>;
}

export class GitHubReviewQueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubReviewQueueError";
  }
}

export type GitHubReviewQueueState = "queued" | "leased" | "completed" | "dead_letter";

/**
 * Fixed failure codes that may be persisted by `retry`.
 * Callers must map exceptions to one of these codes; raw exception text is never stored.
 */
export const GITHUB_REVIEW_FAILURE_CODES = [
  "WORKER_FAILURE",
  "ANALYSIS_FAILED",
  "TOKEN_EXCHANGE_FAILED",
  "PULL_REQUEST_FETCH_FAILED",
  "PUBLISH_FAILED",
  "GITHUB_RATE_LIMIT",
  "GITHUB_AUTH_FAILED",
  "GITHUB_NOT_FOUND",
  "GITHUB_API_FAILED",
  "HTTP_5XX",
  "NETWORK_ERROR",
  "TIMEOUT",
  "INVALID_JOB",
  "LEASE_LOST",
  "STALE_ATTEMPT"
] as const;

export type GitHubReviewFailureCode = (typeof GITHUB_REVIEW_FAILURE_CODES)[number];

const GITHUB_REVIEW_FAILURE_CODE_SET: ReadonlySet<string> = new Set(GITHUB_REVIEW_FAILURE_CODES);

export interface ClaimGitHubReviewJobOptions {
  leaseMs?: number;
  maxAttempts?: number;
}

export interface RetryGitHubReviewJobOptions {
  maxAttempts?: number;
  delayMs?: number;
}

export interface ClaimedGitHubReviewJob {
  id: string;
  deliveryId: string;
  job: GitHubPullRequestReviewJob;
  attempts: number;
  leaseExpiresAt: string;
  /** Unique fencing token that proves ownership of this specific lease. */
  fencingToken: string;
  /** Alias for fencingToken. */
  leaseToken: string;
  /** Alias for fencingToken, for callers that model claims as generations. */
  leaseGeneration: string;
}

export interface DeadLetteredGitHubReviewJob {
  id: string;
  deliveryId: string;
  /** Null when the stored payload itself is malformed and cannot be reconstructed. */
  job: GitHubPullRequestReviewJob | null;
  attempts: number;
  failureCode: string | null;
  deadLetteredAt: string;
  /** True when the dead-letter row was created because its payload was invalid. */
  invalidPayload?: boolean;
}

interface QueueJobRow extends Record<string, unknown> {
  id: string | number;
  delivery_id: string;
  payload: unknown;
  attempts: number;
  locked_until?: Date | string | null;
  fencing_token?: string | null;
  last_error_code?: string | null;
  dead_lettered_at?: Date | string | null;
}

const REVIEW_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new GitHubReviewQueueError("Invalid review queue job: " + field + " is required.");
  }
  return value;
}

function requiredPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new GitHubReviewQueueError("Invalid review queue job: " + field + " must be a positive integer.");
  }
  return value;
}

function requiredNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new GitHubReviewQueueError("Invalid review queue job: " + field + " must be a non-negative integer.");
  }
  return value;
}

function normalizeJob(value: unknown): GitHubPullRequestReviewJob {
  if (!isRecord(value) || value.schemaVersion !== "forgeiq.github.pr-review-job.v1" || !isRecord(value.event)) {
    throw new GitHubReviewQueueError("Unsupported ForgeIQ GitHub review job payload.");
  }

  const deliveryId = requiredString(value.deliveryId, "deliveryId");
  if (!/^[A-Za-z0-9-]{1,128}$/.test(deliveryId)) {
    throw new GitHubReviewQueueError("Invalid review queue job: deliveryId has an unsupported format.");
  }
  const acceptedAt = requiredString(value.acceptedAt, "acceptedAt");
  if (!Number.isFinite(Date.parse(acceptedAt))) {
    throw new GitHubReviewQueueError("Invalid review queue job: acceptedAt must be a valid timestamp.");
  }

  const event = value.event;
  if (event.event !== "pull_request" || typeof event.action !== "string" || !REVIEW_ACTIONS.has(event.action)) {
    throw new GitHubReviewQueueError("Invalid review queue job: event must be an actionable pull_request event.");
  }
  if (event.deliveryId !== deliveryId) {
    throw new GitHubReviewQueueError("Review queue job delivery ID does not match its event.");
  }
  const installationId = requiredPositiveInteger(event.installationId, "event.installationId");
  if (!isRecord(event.repository) || !isRecord(event.pullRequest)) {
    throw new GitHubReviewQueueError("Invalid review queue job: repository and pullRequest are required.");
  }

  const repository = event.repository;
  const owner = requiredString(repository.owner, "event.repository.owner");
  const name = requiredString(repository.name, "event.repository.name");
  const fullName = requiredString(repository.fullName, "event.repository.fullName");
  if (fullName.toLowerCase() !== (owner + "/" + name).toLowerCase()) {
    throw new GitHubReviewQueueError("Review queue repository identity is inconsistent.");
  }

  const pullRequest = event.pullRequest;
  const number = requiredPositiveInteger(pullRequest.number, "event.pullRequest.number");
  if (typeof pullRequest.draft !== "boolean") {
    throw new GitHubReviewQueueError("Invalid review queue job: event.pullRequest.draft must be boolean.");
  }

  // Copy only known webhook fields. Unexpected runtime properties, including credentials,
  // are intentionally excluded from the durable JSON payload.
  return {
    schemaVersion: "forgeiq.github.pr-review-job.v1",
    deliveryId,
    acceptedAt: new Date(Date.parse(acceptedAt)).toISOString(),
    event: {
      event: "pull_request",
      action: event.action as GitHubPullRequestReviewJob["event"]["action"],
      deliveryId,
      installationId,
      repository: {
        owner,
        name,
        fullName,
        htmlUrl: requiredString(repository.htmlUrl, "event.repository.htmlUrl")
      },
      pullRequest: {
        number,
        title: requiredString(pullRequest.title, "event.pullRequest.title"),
        htmlUrl: requiredString(pullRequest.htmlUrl, "event.pullRequest.htmlUrl"),
        baseSha: requiredString(pullRequest.baseSha, "event.pullRequest.baseSha"),
        headSha: requiredString(pullRequest.headSha, "event.pullRequest.headSha"),
        draft: pullRequest.draft,
        author: requiredString(pullRequest.author, "event.pullRequest.author")
      }
    }
  };
}

function deserializeJob(payload: unknown, deliveryId: string): GitHubPullRequestReviewJob {
  let value = payload;
  if (typeof payload === "string") {
    try {
      value = JSON.parse(payload) as unknown;
    } catch {
      throw new GitHubReviewQueueError("Stored review queue payload is not valid JSON.");
    }
  }
  const job = normalizeJob(value);
  if (job.deliveryId !== deliveryId) {
    throw new GitHubReviewQueueError("Stored queue delivery ID does not match its payload.");
  }
  return job;
}

/**
 * Deterministic serialization key for all work targeting one pull-request head.
 * Different repositories, pull requests or head commits may run concurrently.
 */
export function githubReviewHeadKey(job: GitHubPullRequestReviewJob): string {
  const repository = job.event.repository.fullName.toLowerCase();
  const number = job.event.pullRequest.number;
  const headSha = job.event.pullRequest.headSha;
  return repository + "#" + number + "@" + headSha;
}

function rowId(value: unknown): string {
  if ((typeof value !== "string" && typeof value !== "number") || String(value).length === 0) {
    throw new GitHubReviewQueueError("PostgreSQL returned an invalid review queue job ID.");
  }
  return String(value);
}

function timestamp(value: unknown, field: string): string {
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) {
    throw new GitHubReviewQueueError("PostgreSQL returned an invalid " + field + ".");
  }
  return date.toISOString();
}

function validateWorkerId(workerId: string): string {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(workerId)) {
    throw new GitHubReviewQueueError("workerId must be 1–128 safe identifier characters.");
  }
  return workerId;
}

function normalizeFencingToken(value: string | number): string {
  if ((typeof value !== "string" && typeof value !== "number") || String(value).trim().length === 0) {
    throw new GitHubReviewQueueError("A valid fencing token from claim() is required for lease updates.");
  }
  return String(value);
}

function validateLeaseMs(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1_000 || value > 3_600_000) {
    throw new GitHubReviewQueueError("leaseMs must be between 1000 and 3600000.");
  }
  return value;
}

function validateMaxAttempts(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 20) {
    throw new GitHubReviewQueueError("maxAttempts must be between 1 and 20.");
  }
  return value;
}

function validateDelayMs(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 86_400_000) {
    throw new GitHubReviewQueueError("delayMs must be between 0 and 86400000.");
  }
  return value;
}

function validateFailureCode(value: string): GitHubReviewFailureCode {
  if (!GITHUB_REVIEW_FAILURE_CODE_SET.has(value)) {
    throw new GitHubReviewQueueError(
      "failureCode must be one of the fixed GitHub review failure codes; do not store raw error text."
    );
  }
  return value as GitHubReviewFailureCode;
}

async function withClient<T>(pool: PgPoolLike, action: (client: PgConnectionLike) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await action(client);
  } finally {
    client.release();
  }
}

async function withTransaction<T>(pool: PgPoolLike, action: (client: PgConnectionLike) => Promise<T>): Promise<T> {
  return withClient(pool, async (client) => {
    await client.query("BEGIN");
    try {
      const result = await action(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original operation error.
      }
      throw error;
    }
  });
}

/**
 * PostgreSQL-backed inbox/outbox and lease queue for GitHub pull-request review jobs.
 * Apply the versioned SQL migration before constructing this adapter.
 */
export class PostgresGitHubReviewQueue {
  constructor(private readonly pool: PgPoolLike) {}

  /** Inserts the delivery inbox row and queue row in one transaction. */
  async enqueue(jobInput: GitHubPullRequestReviewJob): Promise<{ accepted: boolean }> {
    const job = normalizeJob(jobInput);
    return withTransaction(this.pool, async (client) => {
      const inbox = await client.query<{ delivery_id: string }>(
        `INSERT INTO forgeiq_github_webhook_deliveries (delivery_id)
         VALUES ($1)
         ON CONFLICT (delivery_id) DO NOTHING
         RETURNING delivery_id`,
        [job.deliveryId]
      );
      if (inbox.rows.length === 0) return { accepted: false };

      await client.query(
        `INSERT INTO forgeiq_github_review_jobs (delivery_id, payload)
         VALUES ($1, $2::jsonb)`,
        [job.deliveryId, JSON.stringify(job)]
      );
      return { accepted: true };
    });
  }

  /** Claims one available job under a row lock and dead-letters expired exhausted leases. */
  async claim(
    workerIdInput: string,
    options: ClaimGitHubReviewJobOptions = {}
  ): Promise<ClaimedGitHubReviewJob | null> {
    const workerId = validateWorkerId(workerIdInput);
    const leaseMs = validateLeaseMs(options.leaseMs ?? 120_000);
    const maxAttempts = validateMaxAttempts(options.maxAttempts ?? 5);

    return withTransaction(this.pool, async (client) => {
      await client.query(
        `UPDATE forgeiq_github_review_jobs
         SET state = 'dead_letter',
             locked_by = NULL,
             locked_until = NULL,
             fencing_token = NULL,
             last_error_code = 'LEASE_EXHAUSTED',
             dead_lettered_at = clock_timestamp(),
             updated_at = clock_timestamp()
         WHERE state = 'leased'
           AND locked_until <= clock_timestamp()
           AND attempts >= $1`,
        [maxAttempts]
      );

      for (;;) {
        const candidates = await client.query<QueueJobRow>(
          `SELECT id, delivery_id, payload, attempts
           FROM forgeiq_github_review_jobs
           WHERE (state = 'queued' AND available_at <= clock_timestamp() AND attempts < $1)
              OR (state = 'leased' AND locked_until <= clock_timestamp() AND attempts < $1)
           ORDER BY available_at ASC, created_at ASC, id ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
          [maxAttempts]
        );
        const candidate = candidates.rows[0];
        if (!candidate) return null;

        const parsed = (() => {
          try {
            const deliveryId = requiredString(candidate.delivery_id, "delivery_id");
            return { deliveryId, job: deserializeJob(candidate.payload, deliveryId) };
          } catch (error) {
            if (error instanceof GitHubReviewQueueError) return null;
            throw error;
          }
        })();

        if (!parsed) {
          // Keep a malformed row from blocking every later job. Dead-letter it inside the
          // same transaction, commit that transition, and continue with the next candidate.
          await client.query(
            `UPDATE forgeiq_github_review_jobs
             SET state = 'dead_letter',
                 locked_by = NULL,
                 locked_until = NULL,
                 fencing_token = NULL,
                 last_error_code = 'INVALID_JOB',
                 dead_lettered_at = clock_timestamp(),
                 updated_at = clock_timestamp()
             WHERE id = $1 AND state IN ('queued', 'leased')`,
            [candidate.id]
          );
          continue;
        }

        const fencingToken = randomUUID();
        const claimed = await client.query<QueueJobRow>(
          `UPDATE forgeiq_github_review_jobs
           SET state = 'leased',
               attempts = attempts + 1,
               locked_by = $2,
               locked_until = clock_timestamp() + ($3 * INTERVAL '1 millisecond'),
               fencing_token = $4,
               updated_at = clock_timestamp()
           WHERE id = $1
           RETURNING id, delivery_id, payload, attempts, locked_until, fencing_token`,
          [candidate.id, workerId, leaseMs, fencingToken]
        );
        const row = claimed.rows[0];
        if (!row) throw new GitHubReviewQueueError("The selected review queue job could not be leased.");

        const storedFencingToken = requiredString(row.fencing_token, "fencing_token");
        return {
          id: rowId(row.id),
          deliveryId: parsed.deliveryId,
          job: parsed.job,
          attempts: requiredPositiveInteger(row.attempts, "attempts"),
          leaseExpiresAt: timestamp(row.locked_until, "locked_until"),
          fencingToken: storedFencingToken,
          leaseToken: storedFencingToken,
          leaseGeneration: storedFencingToken
        };
      }
    });
  }

  /** Completes a job only while the caller still owns an unexpired, fenced lease. */
  async ack(
    jobIdInput: string,
    workerIdInput: string,
    fencingTokenInput: string | number
  ): Promise<boolean> {
    const jobId = rowId(jobIdInput);
    const workerId = validateWorkerId(workerIdInput);
    const fencingToken = normalizeFencingToken(fencingTokenInput);
    return withClient(this.pool, async (client) => {
      const result = await client.query<{ id: string }>(
        `UPDATE forgeiq_github_review_jobs
         SET state = 'completed',
             locked_by = NULL,
             locked_until = NULL,
             fencing_token = NULL,
             completed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
           AND state = 'leased'
           AND locked_by = $2
           AND fencing_token = $3
           AND locked_until > clock_timestamp()
         RETURNING id`,
        [jobId, workerId, fencingToken]
      );
      return result.rows.length > 0;
    });
  }

  /** Schedules a retry or dead-letters the job after maxAttempts. */
  async retry(
    jobIdInput: string,
    workerIdInput: string,
    fencingTokenInput: string | number,
    failureCodeInput: string,
    options: RetryGitHubReviewJobOptions = {}
  ): Promise<"queued" | "dead_letter" | "lease_lost"> {
    const jobId = rowId(jobIdInput);
    const workerId = validateWorkerId(workerIdInput);
    const fencingToken = normalizeFencingToken(fencingTokenInput);
    const failureCode = validateFailureCode(failureCodeInput);
    const maxAttempts = validateMaxAttempts(options.maxAttempts ?? 5);
    const delayMs = validateDelayMs(options.delayMs ?? 5_000);

    return withClient(this.pool, async (client) => {
      const result = await client.query<{ state: "queued" | "dead_letter" }>(
        `UPDATE forgeiq_github_review_jobs
         SET state = CASE WHEN attempts >= $4 THEN 'dead_letter' ELSE 'queued' END,
             available_at = CASE WHEN attempts >= $4 THEN available_at
                                 ELSE clock_timestamp() + ($5 * INTERVAL '1 millisecond') END,
             locked_by = NULL,
             locked_until = NULL,
             fencing_token = NULL,
             last_error_code = $6,
             dead_lettered_at = CASE WHEN attempts >= $4 THEN clock_timestamp() ELSE NULL END,
             updated_at = clock_timestamp()
         WHERE id = $1
           AND state = 'leased'
           AND locked_by = $2
           AND fencing_token = $3
           AND locked_until > clock_timestamp()
         RETURNING state`,
        [jobId, workerId, fencingToken, maxAttempts, delayMs, failureCode]
      );
      return result.rows[0]?.state ?? "lease_lost";
    });
  }

  /** Extends an active fenced lease, returning false if it expired or ownership changed. */
  async heartbeat(
    jobIdInput: string,
    workerIdInput: string,
    fencingTokenInput: string | number,
    leaseMsInput = 120_000
  ): Promise<boolean> {
    const jobId = rowId(jobIdInput);
    const workerId = validateWorkerId(workerIdInput);
    const fencingToken = normalizeFencingToken(fencingTokenInput);
    const leaseMs = validateLeaseMs(leaseMsInput);
    return withClient(this.pool, async (client) => {
      const result = await client.query<{ id: string }>(
        `UPDATE forgeiq_github_review_jobs
         SET locked_until = clock_timestamp() + ($4 * INTERVAL '1 millisecond'),
             updated_at = clock_timestamp()
         WHERE id = $1
           AND state = 'leased'
           AND locked_by = $2
           AND fencing_token = $3
           AND locked_until > clock_timestamp()
         RETURNING id`,
        [jobId, workerId, fencingToken, leaseMs]
      );
      return result.rows.length > 0;
    });
  }

  /**
   * Serializes processing and publication for one pull-request head across all workers.
   * Uses a PostgreSQL session advisory lock, so the pool must allow more than one connection
   * when callers perform other queue operations inside the locked action.
   */
  async withReviewHeadLock<T>(
    jobInput: GitHubPullRequestReviewJob,
    action: () => Promise<T>
  ): Promise<T> {
    const job = normalizeJob(jobInput);
    const key = githubReviewHeadKey(job);
    return withClient(this.pool, async (client) => {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
      try {
        return await action();
      } finally {
        try {
          await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
        } catch {
          // A failed unlock usually means the server closed the session. Release any remaining
          // session locks only if the connection is still usable.
          try {
            await client.query("SELECT pg_advisory_unlock_all()");
          } catch {
            // The original action result/error already reflects the important outcome.
          }
        }
      }
    });
  }

  /** Lists dead-letter jobs for operator inspection without exposing raw exception messages. */
  async listDeadLetters(limitInput = 25): Promise<DeadLetteredGitHubReviewJob[]> {
    if (!Number.isSafeInteger(limitInput) || limitInput < 1 || limitInput > 100) {
      throw new GitHubReviewQueueError("dead-letter limit must be between 1 and 100.");
    }
    return withClient(this.pool, async (client) => {
      const result = await client.query<QueueJobRow>(
        `SELECT id, delivery_id, payload, attempts, last_error_code, dead_lettered_at
         FROM forgeiq_github_review_jobs
         WHERE state = 'dead_letter'
         ORDER BY dead_lettered_at ASC, id ASC
         LIMIT $1`,
        [limitInput]
      );
      return result.rows.map((row) => {
        const deliveryId = requiredString(row.delivery_id, "delivery_id");
        let job: GitHubPullRequestReviewJob | null = null;
        try {
          job = deserializeJob(row.payload, deliveryId);
        } catch (error) {
          if (!(error instanceof GitHubReviewQueueError)) throw error;
        }
        return {
          id: rowId(row.id),
          deliveryId,
          job,
          attempts: requiredNonNegativeInteger(row.attempts, "attempts"),
          failureCode: typeof row.last_error_code === "string" ? row.last_error_code : null,
          deadLetteredAt: timestamp(row.dead_lettered_at, "dead_lettered_at"),
          ...(job === null ? { invalidPayload: true } : {})
        };
      });
    });
  }

  /** Requeues a dead-letter item for an operator-approved replay and resets its attempt counter. */
  async requeueDeadLetter(jobIdInput: string): Promise<boolean> {
    const jobId = rowId(jobIdInput);
    return withClient(this.pool, async (client) => {
      const result = await client.query<{ id: string }>(
        `UPDATE forgeiq_github_review_jobs
         SET state = 'queued',
             attempts = 0,
             available_at = NOW(),
             locked_by = NULL,
             locked_until = NULL,
             fencing_token = NULL,
             last_error_code = NULL,
             dead_lettered_at = NULL,
             updated_at = NOW()
         WHERE id = $1 AND state = 'dead_letter'
         RETURNING id`,
        [jobId]
      );
      return result.rows.length > 0;
    });
  }
}
