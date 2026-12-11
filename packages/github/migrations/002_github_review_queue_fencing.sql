-- ForgeIQ v0.2.4 per-claim fencing tokens.
-- Apply to installations that already created the v0.2.3 review queue tables.

ALTER TABLE forgeiq_github_review_jobs
  ADD COLUMN IF NOT EXISTS fencing_token text;
