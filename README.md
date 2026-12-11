# ForgeIQ

**AI Engineering Intelligence — Understand · Review · Test · Build**

**Current release:** `v0.2.1` · TypeScript monorepo · Node.js 22+

ForgeIQ combines repository intelligence, deterministic code checks and evidence-validated AI review. The current release adds a real OpenAI-compatible model adapter, five specialist review passes, model routing and usage telemetry. AI calls are explicitly opt-in; a normal review remains local and deterministic.

## v0.2.1 — AI Model Integration & Review Intelligence

Build status: [v0.2.1 verification report](docs/BUILD-STATUS-0.2.1.md) · [v0.2.0 historical report](docs/BUILD-STATUS-0.2.0.md)

### AI model integration

- `OpenAICompatibleReviewProvider` calls an OpenAI Chat Completions-compatible endpoint using Node's native `fetch`; no vendor SDK dependency is required.
- Uses Structured Outputs with a strict JSON Schema by default, with JSON mode available for compatible gateways that do not support schema-constrained output.
- Supports custom API base URLs, configurable model names, request timeouts, bounded retries and output-token limits.
- API keys are read from environment variables and are never accepted as CLI argument values or included in reports.
- Token usage and request metadata are recorded when supplied by the model API. Cost is estimated only when the caller explicitly configures input/output token prices; ForgeIQ does not hard-code model prices.

### Specialist review intelligence

The reviewer can run five sequential specialist passes:

1. **Security** — injection, authorization, secrets and trust-boundary issues.
2. **Correctness** — logic errors, broken conditions, data corruption and edge cases.
3. **Reliability** — error handling, resource lifecycle and concurrency failures.
4. **Performance** — complexity, repeated I/O, unbounded work and avoidable overhead.
5. **Testing** — missing tests, weak assertions and regression coverage gaps.

- `ReviewModelRouter` can route specialist passes to different providers or models.
- The default CLI makes up to five sequential model calls when `--ai` is enabled; `--max-model-calls` limits this number.
- Findings are reconciled across passes. Duplicate evidence is merged while retaining the strongest severity and confidence.
- Model output remains untrusted until the local validator verifies file membership, changed-line position, field limits, category/severity and exact source evidence.
- Credentials and likely secret values are redacted from changed source and related context before external model submission. Static findings also mask credential evidence in reports.
- Provider failures retain deterministic findings and are represented as warnings.

### Review reports and telemetry

- JSON and Markdown reports include static/AI finding counts and severity breakdowns.
- Model telemetry includes provider, model, specialist, input/output/total tokens, latency and request ID.
- Estimated USD cost is `null` unless prices for both input and output tokens were explicitly configured.
- AI is off by default. No model API key is required for local deterministic checks.

## Existing repository intelligence

### Repository and monorepo analysis

- Scans TypeScript/JavaScript source files without running package scripts or build tools.
- Parses imports, re-exports, symbols and source locations using the TypeScript Compiler API.
- Resolves relative imports, TypeScript `paths` aliases and workspace package imports.
- Understands common `package.json#exports` forms, including conditional exports and subpath wildcards.
- Reads pnpm workspace patterns and npm/Yarn `workspaces` patterns.
- Builds workspace dependency edges and records package ownership.

### Persistent incremental indexing

- Persists AST metadata under the user's OS cache directory, outside the scanned repository.
- Uses SHA-256 hashes to reuse unchanged AST records and re-index changed files.
- Rebuilds dependency graphs on every scan, invalidates deleted paths and supports `--cache-dir` / `--no-cache`.
- Stores paths, hashes and AST metadata, not source contents.

### GitHub integration

- Verifies webhook HMAC-SHA256 signatures against raw request bodies.
- Normalizes `pull_request` event payloads.
- Generates GitHub App RS256 JWTs and exchanges them for short-lived installation tokens.
- Fetches pull request metadata and paginated file patches through an injectable REST client.
- Provides a PostgreSQL-backed webhook inbox and review-job queue with delivery deduplication, `SKIP LOCKED` leases, per-claim fencing tokens, retries and dead-letter replay.
- Runs real PostgreSQL integration tests in CI for concurrent claims, lease recovery, same-head serialization, lease-loss cancellation, malformed-payload dead-lettering and end-to-end webhook-to-review processing.
- Provides `forgeiq github-pr` with environment-only token input.

## Requirements and installation

- Node.js 22 or newer.
- pnpm 12.27.0 (pinned in `packageManager`).
- Git on `PATH` for local diff analysis.

```bash
corepack enable
corepack prepare pnpm@12.27.0 --activate
pnpm install
pnpm verify
```

The repository should commit the generated `pnpm-lock.yaml` after installing dependencies. CI should use `pnpm install --frozen-lockfile`.

## First run

```bash
# Inventory the sample repository.
pnpm scan -- --repo ./examples/sample-repo --format markdown

# Analyze a commit/branch range.
pnpm analyze -- --repo . --base origin/main --head HEAD --format json --out ./repo-context.json

# Deterministic review only (does not call a model).
pnpm review -- --repo . --base origin/main --head HEAD --format markdown

# Review with an OpenAI-compatible model.
export OPENAI_API_KEY="<secret-from-your-secret-manager>"
pnpm review -- --repo . \
  --base origin/main --head HEAD \
  --ai --model "<your-model-id>" \
  --max-model-calls 5 \
  --format json --out ./forgeiq-review.json

# Use an OpenAI-compatible gateway instead of api.openai.com.
pnpm review -- --repo . --ai --model "<your-model-id>" \
  --base-url "https://<gateway-host>/v1" \
  --api-key-env FORGEIQ_GATEWAY_KEY

# Limit calls and set explicit token prices for estimated cost reporting.
pnpm review -- --repo . --ai --model "<your-model-id>" \
  --max-model-calls 2 \
  --input-cost-per-1m 2.00 --output-cost-per-1m 8.00
```

Never pass API keys directly as CLI values or commit them. Use a secret manager or environment injection. When `--ai` is enabled, changed source and bounded related repository context are sent to the configured model endpoint after best-effort secret redaction. Review your organization's source-code disclosure policy before enabling external model calls.

## Model configuration

| Option | Default | Description |
|---|---|---|
| `--ai` | off | Enable model-backed specialist review. |
| `--model <id>` | none | Required with `--ai`; may also use `FORGEIQ_MODEL`. |
| `--api-key-env <name>` | `OPENAI_API_KEY` | Environment variable holding the API key. |
| `--base-url <url>` | `https://api.openai.com/v1` | OpenAI-compatible API root; may also use `FORGEIQ_BASE_URL`. Remote URLs must use HTTPS. |
| `--max-model-calls <n>` | `5` | Specialist pass limit from 1 to 5. Passes run sequentially. |
| `--timeout-ms <n>` | `45000` | Per-request timeout from 1,000 to 180,000 ms. |
| `--max-retries <n>` | `2` | Retry limit from 0 to 5 for network errors and transient HTTP statuses. |
| `--max-output-tokens <n>` | `2500` | Model output budget from 128 to 16,000 tokens; may also use `FORGEIQ_MAX_OUTPUT_TOKENS`. |
| `--structured-output <mode>` | `json_schema` | `json_schema` or `json_object`. |
| `--input-cost-per-1m <usd>` | none | Explicit input-token price per million tokens. |
| `--output-cost-per-1m <usd>` | none | Explicit output-token price per million tokens; configure together with input price. |

The OpenAI-compatible adapter uses the Chat Completions endpoint and supports strict JSON Schema output. Some compatible gateways expose only JSON mode; configure `--structured-output json_object` in the CLI if needed. The adapter is intentionally SDK-free so additional providers can be added behind `ReviewModelProvider`.

## Programmatic usage

```ts
import { reviewRepository, OpenAICompatibleReviewProvider, ReviewModelRouter } from "@forgeiq/reviewer";

const defaultProvider = new OpenAICompatibleReviewProvider({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.FORGEIQ_MODEL!,
  pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 8 }
});

// Optional: route a specialist to a dedicated model/provider.
const provider = new ReviewModelRouter({
  default: defaultProvider,
  specialists: {
    security: defaultProvider
  }
});

const report = await reviewRepository(repositoryIndex, gitChangeSet, {
  provider,
  maxModelCalls: 5,
  minSeverity: "low"
});
```

`ReviewModelProvider` implementations return untrusted data. ForgeIQ rebuilds finding IDs and fingerprints locally, validates changed-line references and exact evidence, reconciles duplicates across specialist passes, and records provider usage only from the adapter's response metadata.

## GitHub pull-request ingestion

```bash
export GITHUB_TOKEN="<read-only-token>"
pnpm --filter @forgeiq/cli start -- github-pr \
  --owner <owner> --repository <repository> --pull <number> \
  --token-env GITHUB_TOKEN --format json --out ./pull-request-snapshot.json
```

The `@forgeiq/github` package exports `verifyGitHubWebhookSignature`, `parseGitHubPullRequestWebhook`, `fetchGitHubPullRequest`, `createGitHubAppJwt` and `createGitHubInstallationToken`. A hosted deployment still needs an HTTPS receiver, secure private-key storage, durable queueing, delivery deduplication and retry handling.

## Workspace packages

- `@forgeiq/contracts` — shared versioned domain and telemetry contracts.
- `@forgeiq/git` — read-only local Git integration.
- `@forgeiq/repository-intel` — scanner, AST indexer, module resolver, workspace graph, cache and context report.
- `@forgeiq/github` — webhook and GitHub REST pull-request adapters, review publishing and the optional PostgreSQL durable queue.
- `@forgeiq/reviewer` — deterministic rules, provider adapters, specialist routing, evidence validation and reporting.
- `@forgeiq/cli` — `forgeiq` developer CLI.

## Safety boundaries

- Repository scanning does not execute package scripts, tests, build tools or lifecycle hooks.
- Model calls are opt-in. Do not enable them unless the configured provider is approved to receive the changed code/context.
- Secret redaction is best-effort, not a guarantee; inspect source and follow organizational data policies.
- API keys are read from environment variables and are never serialized into review results.
- Remote model base URLs must use HTTPS; plain HTTP is allowed only for localhost development.
- Model findings are advisory and cannot apply patches, push branches, approve or merge pull requests.
- A clean report does not prove that code is correct or secure.

## v0.2.1 verification and limitations

- [x] Native-fetch OpenAI-compatible Chat Completions adapter.
- [x] Strict JSON Schema and optional JSON mode.
- [x] Bounded timeout (including response-body reads), redirect rejection and transient-failure retries.
- [x] Configurable model output-token budget.
- [x] Five specialist review passes and per-specialist model routing.
- [x] Cross-pass finding reconciliation and evidence validation.
- [x] Best-effort source/context secret redaction.
- [x] Token, latency, request ID and optional cost telemetry.
- [x] CLI opt-in model configuration with environment-only credentials.
- [x] End-to-end reviewer integration test using the actual adapter class and mocked HTTP transport.
- [x] Configurable maximum output-token budget.
- [ ] Live provider call with an explicitly configured account/model.
- [ ] Labeled golden dataset and human-reviewed precision/recall gates.
- [ ] PR inline-comment publishing, CI status checks and hosted webhook worker.

Verification: TypeScript project-reference build passed; all 51 automated tests passed; the full CLI completed a review against a local mock provider and emitted an evidence-validated AI finding with model telemetry. Provider tests use mocked transports; no live API key or paid model call was used in this build environment.
