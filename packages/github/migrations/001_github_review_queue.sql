-- ForgeIQ v0.2.3 durable GitHub review queue.
-- Apply once before constructing PostgresGitHubReviewQueue.

CREATE TABLE IF NOT EXISTS forgeiq_github_webhook_deliveries (
  delivery_id text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS forgeiq_github_review_jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id text NOT NULL UNIQUE
    REFERENCES forgeiq_github_webhook_deliveries(delivery_id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'leased', 'completed', 'dead_letter')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT NOW(),
  locked_by text,
  locked_until timestamptz,
  fencing_token text,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  completed_at timestamptz,
  dead_lettered_at timestamptz,
  CONSTRAINT forgeiq_github_review_jobs_lease_consistency CHECK (
    (state = 'leased' AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
    OR
    (state <> 'leased' AND locked_by IS NULL AND locked_until IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS forgeiq_github_review_jobs_queued_idx
  ON forgeiq_github_review_jobs (available_at, created_at, id)
  WHERE state = 'queued';

CREATE INDEX IF NOT EXISTS forgeiq_github_review_jobs_expired_lease_idx
  ON forgeiq_github_review_jobs (locked_until, created_at, id)
  WHERE state = 'leased';

CREATE INDEX IF NOT EXISTS forgeiq_github_review_jobs_dead_letter_idx
  ON forgeiq_github_review_jobs (dead_lettered_at, id)
  WHERE state = 'dead_letter';
