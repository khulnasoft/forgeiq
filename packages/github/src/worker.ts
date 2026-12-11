import type { CodeReviewResult, GitHubPullRequestSnapshot } from "@forgeiq/contracts";
import {
  createGitHubInstallationToken,
  type CreateGitHubInstallationTokenOptions,
  type GitHubInstallationToken,
  type GitHubTokenFetch
} from "./app-auth.js";
import {
  fetchGitHubPullRequest,
  type FetchGitHubPullRequestOptions,
  type GitHubFetch
} from "./pull-request.js";
import {
  publishGitHubPullRequestReview,
  type GitHubAutomatedReviewEvent,
  type GitHubReviewFetch,
  type PublishGitHubPullRequestReviewOptions,
  type PublishGitHubPullRequestReviewResult
} from "./review-publisher.js";
import { parseGitHubPullRequestWebhook, verifyGitHubWebhookSignature, type GitHubPullRequestWebhookEvent } from "./webhook.js";

const REVIEW_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

export interface GitHubPullRequestReviewJob {
  schemaVersion: "forgeiq.github.pr-review-job.v1";
  deliveryId: string;
  acceptedAt: string;
  event: GitHubPullRequestWebhookEvent;
}

export interface AcceptGitHubPullRequestWebhookOptions {
  rawBody: string | Uint8Array;
  signatureHeader: string | null | undefined;
  eventName: string;
  deliveryId: string | null | undefined;
  webhookSecret: string;
  now?: Date;
  /**
   * Must durably enqueue the job and enforce a unique constraint on deliveryId.
   * Prefer inserting the inbox record and outbox/queue item in one database transaction.
   */
  enqueue: (job: GitHubPullRequestReviewJob) => Promise<{ accepted: boolean }>;
}

export type AcceptGitHubPullRequestWebhookResult =
  | { status: "queued"; deliveryId: string; job: GitHubPullRequestReviewJob }
  | { status: "duplicate"; deliveryId: string }
  | { status: "ignored"; reason: "unsupported_action"; action: string };

export class GitHubWebhookIntakeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubWebhookIntakeError";
  }
}

/**
 * Authenticates and normalizes a pull_request webhook before it enters a durable queue.
 * Invalid signatures and malformed deliveries must be rejected without enqueueing.
 */
export async function acceptGitHubPullRequestWebhook(
  options: AcceptGitHubPullRequestWebhookOptions
): Promise<AcceptGitHubPullRequestWebhookResult> {
  if (!verifyGitHubWebhookSignature(options.rawBody, options.signatureHeader, options.webhookSecret)) {
    throw new GitHubWebhookIntakeError("Invalid GitHub webhook signature.");
  }

  const rawText = typeof options.rawBody === "string"
    ? options.rawBody
    : Buffer.from(options.rawBody).toString("utf8");
  let payload: unknown;
  try {
    payload = JSON.parse(rawText) as unknown;
  } catch {
    throw new GitHubWebhookIntakeError("Invalid GitHub webhook JSON body.");
  }

  let event: GitHubPullRequestWebhookEvent;
  try {
    event = parseGitHubPullRequestWebhook(options.eventName, payload, options.deliveryId);
  } catch (error) {
    throw new GitHubWebhookIntakeError(error instanceof Error ? error.message : "Invalid GitHub pull-request webhook.");
  }

  if (!REVIEW_ACTIONS.has(event.action)) {
    return { status: "ignored", reason: "unsupported_action", action: event.action };
  }
  if (typeof options.deliveryId !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(options.deliveryId)) {
    throw new GitHubWebhookIntakeError("A valid x-github-delivery identifier is required.");
  }
  if (event.installationId === null || event.installationId < 1) {
    throw new GitHubWebhookIntakeError("A GitHub App installation is required for pull-request review jobs.");
  }

  const acceptedAt = options.now ?? new Date();
  if (!Number.isFinite(acceptedAt.getTime())) throw new GitHubWebhookIntakeError("Invalid webhook acceptance timestamp.");

  const job: GitHubPullRequestReviewJob = {
    schemaVersion: "forgeiq.github.pr-review-job.v1",
    deliveryId: options.deliveryId,
    acceptedAt: acceptedAt.toISOString(),
    event
  };

  // If persistence fails, propagate the error so the webhook endpoint can return a retryable failure.
  const persisted = await options.enqueue(job);
  return persisted.accepted
    ? { status: "queued", deliveryId: options.deliveryId, job }
    : { status: "duplicate", deliveryId: options.deliveryId };
}

export interface GitHubPullRequestReviewWorkerDependencies {
  createInstallationToken?: (options: CreateGitHubInstallationTokenOptions) => Promise<GitHubInstallationToken>;
  fetchPullRequest?: (options: FetchGitHubPullRequestOptions) => Promise<GitHubPullRequestSnapshot>;
  publishReview?: (options: PublishGitHubPullRequestReviewOptions) => Promise<PublishGitHubPullRequestReviewResult>;
}

export interface ProcessGitHubPullRequestReviewJobOptions {
  job: GitHubPullRequestReviewJob;
  appId: string;
  privateKey: string;
  apiBaseUrl?: string;
  maxFiles?: number;
  maxInlineComments?: number;
  /** GitHub login used by the installed ForgeIQ App to submit pull-request reviews. */
  publisherLogin: string;
  publishEvent?: GitHubAutomatedReviewEvent;
  tokenFetch?: GitHubTokenFetch;
  pullRequestFetch?: GitHubFetch;
  reviewFetch?: GitHubReviewFetch;
  dependencies?: GitHubPullRequestReviewWorkerDependencies;
  /** Aborted when the queue lease is lost so long-running analysis can stop early. */
  signal?: AbortSignal;
  /** Confirms the queue lease is still owned immediately before publication. */
  assertLease?: () => Promise<void>;
  /**
   * PostgreSQL pool used to acquire the per-head advisory lock for serialization.
   * When provided, the function acquires pg_advisory_lock keyed by repository/#pullRequest@headSha
   * and releases it on completion. If omitted, no serialization guarantee is provided.
   * The pool must implement connect() returning an object with query() and release() methods.
   */
  pool?: any;
  /**
   * Analyze this exact immutable snapshot. The callback must check out snapshot.pullRequest.head.sha
   * in an isolated workspace, avoid executing untrusted PR code, and return that exact base/head SHA.
   */
  analyze: (input: {
    snapshot: GitHubPullRequestSnapshot;
    installationToken: string;
    tokenExpiresAt: string;
    signal?: AbortSignal;
  }) => Promise<CodeReviewResult>;
}

export type ProcessGitHubPullRequestReviewJobResult =
  | { status: "ignored"; reason: "unsupported_action"; deliveryId: string }
  | { status: "closed" | "draft"; deliveryId: string; headSha: string }
  | {
      status: "stale";
      deliveryId: string;
      expectedHeadSha: string;
      currentHeadSha: string;
      expectedBaseSha: string;
      currentBaseSha: string;
    }
  | { status: "skipped"; reason: "files_truncated"; deliveryId: string; headSha: string }
  | { status: "completed"; deliveryId: string; publication: PublishGitHubPullRequestReviewResult };

export class GitHubReviewWorkerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubReviewWorkerError";
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new GitHubReviewWorkerError(
      "Review processing was cancelled because the queue lease was lost or released."
    );
  }
}

/**
 * Runs one durable queue job. The queue host owns retries, leases, dead-lettering and completion.
 * No token or private key is written to the job; installation credentials exist only in this call.
 */
export async function processGitHubPullRequestReviewJob(
  options: ProcessGitHubPullRequestReviewJobOptions
): Promise<ProcessGitHubPullRequestReviewJobResult> {
  const { job } = options;
  throwIfAborted(options.signal);
  if (job.schemaVersion !== "forgeiq.github.pr-review-job.v1"
    || !job.deliveryId
    || job.event.deliveryId !== job.deliveryId) {
    throw new GitHubReviewWorkerError("Invalid or mismatched ForgeIQ GitHub review job.");
  }
  if (!REVIEW_ACTIONS.has(job.event.action)) {
    return { status: "ignored", reason: "unsupported_action", deliveryId: job.deliveryId };
  }
  if (job.event.pullRequest.draft) {
    return { status: "draft", deliveryId: job.deliveryId, headSha: job.event.pullRequest.headSha };
  }
  if (job.event.installationId === null || job.event.installationId < 1) {
    throw new GitHubReviewWorkerError("Review job is missing its GitHub App installation ID.");
  }

  const createToken = options.dependencies?.createInstallationToken ?? createGitHubInstallationToken;
  const fetchPull = options.dependencies?.fetchPullRequest ?? fetchGitHubPullRequest;
  const publish = options.dependencies?.publishReview ?? publishGitHubPullRequestReview;

  const tokenOptions: CreateGitHubInstallationTokenOptions = {
    appId: options.appId,
    privateKey: options.privateKey,
    installationId: job.event.installationId,
    ...(options.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.apiBaseUrl }),
    ...(options.tokenFetch === undefined ? {} : { fetch: options.tokenFetch })
  };
  const installation = await createToken(tokenOptions);

  const snapshotOptions: FetchGitHubPullRequestOptions = {
    owner: job.event.repository.owner,
    repository: job.event.repository.name,
    pullNumber: job.event.pullRequest.number,
    token: installation.token,
    ...(options.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.apiBaseUrl }),
    ...(options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
    ...(options.pullRequestFetch === undefined ? {} : { fetch: options.pullRequestFetch })
  };
  const snapshot = await fetchPull(snapshotOptions);

  if (snapshot.pullRequest.state !== "open") {
    return { status: "closed", deliveryId: job.deliveryId, headSha: snapshot.pullRequest.head.sha };
  }
  if (snapshot.pullRequest.draft) {
    return { status: "draft", deliveryId: job.deliveryId, headSha: snapshot.pullRequest.head.sha };
  }
  if (snapshot.repository.fullName.toLowerCase() !== job.event.repository.fullName.toLowerCase()
    || snapshot.pullRequest.number !== job.event.pullRequest.number) {
    throw new GitHubReviewWorkerError("Fetched pull request identity does not match the webhook delivery.");
  }

  if (snapshot.pullRequest.head.sha !== job.event.pullRequest.headSha
    || snapshot.pullRequest.base.sha !== job.event.pullRequest.baseSha) {
    return {
      status: "stale",
      deliveryId: job.deliveryId,
      expectedHeadSha: job.event.pullRequest.headSha,
      currentHeadSha: snapshot.pullRequest.head.sha,
      expectedBaseSha: job.event.pullRequest.baseSha,
      currentBaseSha: snapshot.pullRequest.base.sha
    };
  }

  // Incomplete GitHub file lists cannot produce a complete repository review; fail closed.
  if (snapshot.filesTruncated) {
    return { status: "skipped", reason: "files_truncated", deliveryId: job.deliveryId, headSha: snapshot.pullRequest.head.sha };
  }

  const review = await options.analyze({
    snapshot,
    installationToken: installation.token,
    tokenExpiresAt: installation.expiresAt,
    ...(options.signal === undefined ? {} : { signal: options.signal })
  });
  throwIfAborted(options.signal);
  if (review.git.head !== snapshot.pullRequest.head.sha || review.git.base !== snapshot.pullRequest.base.sha) {
    throw new GitHubReviewWorkerError(
      "Analyzer result SHA mismatch. Expected base " + snapshot.pullRequest.base.sha
      + " and head " + snapshot.pullRequest.head.sha + ". Refusing to publish."
    );
  }

  // Re-check ownership immediately before the irreversible publication request.
  await options.assertLease?.();
  throwIfAborted(options.signal);

  const publishOptions: PublishGitHubPullRequestReviewOptions = {
    snapshot,
    result: review,
    token: installation.token,
    publisherLogin: options.publisherLogin,
    ...(options.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.apiBaseUrl }),
    ...(options.reviewFetch === undefined ? {} : { fetch: options.reviewFetch }),
    ...(options.publishEvent === undefined ? {} : { event: options.publishEvent }),
    ...(options.maxInlineComments === undefined ? {} : { maxInlineComments: options.maxInlineComments })
  };
  const publication = await publish(publishOptions);
  return { status: "completed", deliveryId: job.deliveryId, publication };
}
