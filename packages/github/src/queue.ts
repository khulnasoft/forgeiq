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
}

export interface DeadLetteredGitHubReviewJob {
  id: string;
  deliveryId: string;
  job: GitHubPullRequestReviewJob;
  attempts: number;
  failureCode: string | null;
  deadLetteredAt: string;
}

interface QueueJobRow extends Record<string, unknown> {
  id: string | number;
  delivery_id: string;
  payload: unknown;
  attempts: number;
  locked_until?: Date | string | null;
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

function validateFailureCode(value: string): string {
  if (!/^[A-Z0-9][A-Z0-9_.:-]{0,63}$/.test(value)) {
    throw new GitHubReviewQueueError("failureCode must be a short uppercase code; do not store raw error text.");
  }
  return value;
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
             last_error_code = 'LEASE_EXHAUSTED',
             dead_lettered_at = NOW(),
             updated_at = NOW()
         WHERE state = 'leased'
           AND locked_until <= NOW()
           AND attempts >= $1`,
        [maxAttempts]
      );

      const candidates = await client.query<QueueJobRow>(
        `SELECT id, delivery_id, payload, attempts
         FROM forgeiq_github_review_jobs
         WHERE (state = 'queued' AND available_at <= NOW())
            OR (state = 'leased' AND locked_until <= NOW() AND attempts < $1)
         ORDER BY available_at ASC, created_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [maxAttempts]
      );
      const candidate = candidates.rows[0];
      if (!candidate) return null;

      const claimed = await client.query<QueueJobRow>(
        `UPDATE forgeiq_github_review_jobs
         SET state = 'leased',
             attempts = attempts + 1,
             locked_by = $2,
             locked_until = NOW() + ($3 * INTERVAL '1 millisecond'),
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, delivery_id, payload, attempts, locked_until`,
        [candidate.id, workerId, leaseMs]
      );
      const row = claimed.rows[0];
      if (!row) throw new GitHubReviewQueueError("The selected review queue job could not be leased.");

      const deliveryId = requiredString(row.delivery_id, "delivery_id");
      return {
        id: rowId(row.id),
        deliveryId,
        job: deserializeJob(row.payload, deliveryId),
        attempts: requiredPositiveInteger(row.attempts, "attempts"),
        leaseExpiresAt: timestamp(row.locked_until, "locked_until")
      };
    });
  }

  /** Completes a job only while the caller still owns an unexpired lease. */
  async ack(jobIdInput: string, workerIdInput: string): Promise<boolean> {
    const jobId = rowId(jobIdInput);
    const workerId = validateWorkerId(workerIdInput);
    return withClient(this.pool, async (client) => {
      const result = await client.query<{ id: string }>(
        `UPDATE forgeiq_github_review_jobs
         SET state = 'completed',
             locked_by = NULL,
             locked_until = NULL,
             completed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
           AND state = 'leased'
           AND locked_by = $2
           AND locked_until > NOW()
         RETURNING id`,
        [jobId, workerId]
      );
      return result.rows.length > 0;
    });
  }

  /** Schedules a retry or dead-letters the job after maxAttempts. */
  async retry(
    jobIdInput: string,
    workerIdInput: string,
    failureCodeInput: string,
    options: RetryGitHubReviewJobOptions = {}
  ): Promise<"queued" | "dead_letter" | "lease_lost"> {
    const jobId = rowId(jobIdInput);
    const workerId = validateWorkerId(workerIdInput);
    const failureCode = validateFailureCode(failureCodeInput);
    const maxAttempts = validateMaxAttempts(options.maxAttempts ?? 5);
    const delayMs = validateDelayMs(options.delayMs ?? 5_000);

    return withClient(this.pool, async (client) => {
      const result = await client.query<{ state: "queued" | "dead_letter" }>(
        `UPDATE forgeiq_github_review_jobs
         SET state = CASE WHEN attempts >= $3 THEN 'dead_letter' ELSE 'queued' END,
             available_at = CASE WHEN attempts >= $3 THEN available_at
                                 ELSE NOW() + ($4 * INTERVAL '1 millisecond') END,
             locked_by = NULL,
             locked_until = NULL,
             last_error_code = $5,
             dead_lettered_at = CASE WHEN attempts >= $3 THEN NOW() ELSE NULL END,
             updated_at = NOW()
         WHERE id = $1
           AND state = 'leased'
           AND locked_by = $2
           AND locked_until > NOW()
         RETURNING state`,
        [jobId, workerId, maxAttempts, delayMs, failureCode]
      );
      return result.rows[0]?.state ?? "lease_lost";
    });
  }

  /** Extends an active lease, returning false if it expired or another worker owns it. */
  async heartbeat(jobIdInput: string, workerIdInput: string, leaseMsInput = 120_000): Promise<boolean> {
    const jobId = rowId(jobIdInput);
    const workerId = validateWorkerId(workerIdInput);
    const leaseMs = validateLeaseMs(leaseMsInput);
    return withClient(this.pool, async (client) => {
      const result = await client.query<{ id: string }>(
        `UPDATE forgeiq_github_review_jobs
         SET locked_until = NOW() + ($3 * INTERVAL '1 millisecond'),
             updated_at = NOW()
         WHERE id = $1
           AND state = 'leased'
           AND locked_by = $2
           AND locked_until > NOW()
         RETURNING id`,
        [jobId, workerId, leaseMs]
      );
      return result.rows.length > 0;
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
        return {
          id: rowId(row.id),
          deliveryId,
          job: deserializeJob(row.payload, deliveryId),
          attempts: requiredPositiveInteger(row.attempts, "attempts"),
          failureCode: typeof row.last_error_code === "string" ? row.last_error_code : null,
          deadLetteredAt: timestamp(row.dead_lettered_at, "dead_lettered_at")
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
