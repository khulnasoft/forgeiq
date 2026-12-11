#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { OutputFormat, GitChangeSet, ReviewSeverity } from "@forgeiq/contracts";
import { measureChangedLineCoverage, readCoverageReport, renderChangedLineCoverageMarkdown, renderCoverageMarkdown } from "@forgeiq/coverage";
import { readGitChanges } from "@forgeiq/git";
import { fetchGitHubPullRequest, renderGitHubPullRequestMarkdown } from "@forgeiq/github";
import { createRepositoryContextReport, renderMarkdownReport, scanRepository } from "@forgeiq/repository-intel";
import { OpenAICompatibleReviewProvider, renderCodeReviewMarkdown, reviewRepository } from "@forgeiq/reviewer";

export interface CliOptions {
  command: "scan" | "analyze" | "review" | "github-pr" | "coverage";
  repo: string;
  base?: string;
  head?: string;
  format: OutputFormat;
  out?: string;
  maxFiles: number;
  noCache: boolean;
  cacheDirectory?: string;
  owner?: string;
  repository?: string;
  pullNumber?: number;
  tokenEnv: string;
  coverageReport?: string | undefined;
  minSeverity?: ReviewSeverity;
  ai: boolean;
  model?: string;
  apiKeyEnv: string;
  baseUrl?: string;
  maxModelCalls: number;
  maxOutputTokens: number;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  timeoutMs: number;
  maxRetries: number;
  structuredOutput: "json_schema" | "json_object";
}

const VALUE_OPTIONS = new Set([
  "repo", "base", "head", "format", "out", "max-files", "cache-dir", "owner", "repository", "pull",
  "token-env", "coverage-report", "min-severity", "model", "api-key-env", "base-url", "max-model-calls",
  "input-cost-per-1m", "output-cost-per-1m", "timeout-ms", "max-retries", "structured-output", "max-output-tokens"
]);

function parseOptionalRate(value: string | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`--${label} must be a non-negative number.`);
  return parsed;
}

export function parseCliArgs(argv: string[]): CliOptions {
  const args = argv.filter((arg) => arg !== "--");
  const commandToken = args[0] ?? "help";
  if (commandToken === "help" || commandToken === "--help" || commandToken === "-h") throw new Error("HELP");
  if (commandToken !== "scan" && commandToken !== "analyze" && commandToken !== "review" && commandToken !== "github-pr" && commandToken !== "coverage") {
    throw new Error(`Unknown command: ${commandToken}. Expected 'scan', 'analyze', 'review', 'github-pr', or 'coverage'.`);
  }

  const values = new Map<string, string>();
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index];
    if (!token?.startsWith("--")) throw new Error(`Unexpected argument: ${token ?? ""}`);
    const key = token.slice(2);
    if (["help", "h"].includes(key)) throw new Error("HELP");
    if (["no-cache", "ai"].includes(key)) {
      if (values.has(key)) throw new Error(`Duplicate flag: --${key}`);
      values.set(key, "true");
      continue;
    }
    if (!VALUE_OPTIONS.has(key)) throw new Error(`Unknown option: --${key}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    values.set(key, value);
    index += 1;
  }

  const formatValue = values.get("format") ?? "markdown";
  if (formatValue !== "markdown" && formatValue !== "json") throw new Error("--format must be 'markdown' or 'json'.");
  const maxFiles = Number(values.get("max-files") ?? "10000");
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 100_000) throw new Error("--max-files must be an integer between 1 and 100000.");
  const base = values.get("base");
  const head = values.get("head");
  if ((base && !head) || (!base && head)) throw new Error("Provide both --base and --head, or neither.");
  if (commandToken === "scan" && (base || head)) throw new Error("The scan command does not accept --base or --head; use analyze or review.");
  if (commandToken === "github-pr" && (base || head)) throw new Error("The github-pr command does not accept --base or --head.");

  const pullNumber = values.has("pull") ? Number(values.get("pull")) : undefined;
  if (commandToken === "github-pr" && (!values.get("owner") || !values.get("repository") || !Number.isSafeInteger(pullNumber) || (pullNumber ?? 0) < 1)) {
    throw new Error("The github-pr command requires --owner, --repository, and a positive --pull number.");
  }

  const minSeverityValue = values.get("min-severity");
  const allowedSeverities = new Set<ReviewSeverity>(["critical", "high", "medium", "low", "info"]);
  if (minSeverityValue && !allowedSeverities.has(minSeverityValue as ReviewSeverity)) throw new Error("--min-severity must be critical, high, medium, low, or info.");

  const tokenEnv = values.get("token-env") ?? "GITHUB_TOKEN";
  const apiKeyEnv = values.get("api-key-env") ?? "OPENAI_API_KEY";
  for (const [label, value] of [["--token-env", tokenEnv], ["--api-key-env", apiKeyEnv]] as const) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error(`${label} must be a valid environment variable name.`);
  }

  const ai = values.has("ai");
  const model = values.get("model") ?? process.env.FORGEIQ_MODEL;
  const baseUrl = values.get("base-url") ?? process.env.FORGEIQ_BASE_URL;
  if (ai && commandToken !== "review") throw new Error("--ai is only supported with the review command.");
  if (ai && !model) throw new Error("--ai requires --model <model-name> or the FORGEIQ_MODEL environment variable.");

  const maxModelCalls = Number(values.get("max-model-calls") ?? "5");
  if (!Number.isInteger(maxModelCalls) || maxModelCalls < 1 || maxModelCalls > 5) throw new Error("--max-model-calls must be an integer between 1 and 5.");
  const timeoutMs = Number(values.get("timeout-ms") ?? "45000");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 180_000) throw new Error("--timeout-ms must be an integer between 1000 and 180000.");
  const maxRetries = Number(values.get("max-retries") ?? "2");
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) throw new Error("--max-retries must be an integer between 0 and 5.");
  const maxOutputTokens = Number(values.get("max-output-tokens") ?? process.env.FORGEIQ_MAX_OUTPUT_TOKENS ?? "2500");
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 128 || maxOutputTokens > 16_000) throw new Error("--max-output-tokens must be an integer between 128 and 16000.");
  const structuredOutput = values.get("structured-output") ?? "json_schema";
  if (structuredOutput !== "json_schema" && structuredOutput !== "json_object") throw new Error("--structured-output must be json_schema or json_object.");
  const inputCostPerMillion = parseOptionalRate(values.get("input-cost-per-1m") ?? process.env.FORGEIQ_INPUT_USD_PER_1M, "input-cost-per-1m");
  const outputCostPerMillion = parseOptionalRate(values.get("output-cost-per-1m") ?? process.env.FORGEIQ_OUTPUT_USD_PER_1M, "output-cost-per-1m");
  if ((inputCostPerMillion === undefined) !== (outputCostPerMillion === undefined)) {
    throw new Error("Provide both --input-cost-per-1m and --output-cost-per-1m (or both matching FORGEIQ_* environment variables) to estimate model cost.");
  }

  const owner = values.get("owner");
  const repository = values.get("repository");
  return {
    command: commandToken,
    repo: path.resolve(values.get("repo") ?? process.cwd()),
    ...(base ? { base } : {}),
    ...(head ? { head } : {}),
    format: formatValue,
    ...(values.get("out") ? { out: path.resolve(values.get("out")!) } : {}),
    maxFiles,
    noCache: values.has("no-cache"),
    ...(values.get("cache-dir") ? { cacheDirectory: path.resolve(values.get("cache-dir")!) } : {}),
    ...(owner ? { owner } : {}),
    ...(repository ? { repository } : {}),
    ...(pullNumber ? { pullNumber } : {}),
    tokenEnv,
    ...(minSeverityValue ? { minSeverity: minSeverityValue as ReviewSeverity } : {}),
    ai,
    ...(model ? { model } : {}),
    apiKeyEnv,
    ...(baseUrl ? { baseUrl } : {}),
    maxModelCalls,
    timeoutMs,
    maxRetries,
    maxOutputTokens,
    structuredOutput,
    ...(inputCostPerMillion !== undefined ? { inputCostPerMillion } : {}),
    ...(outputCostPerMillion !== undefined ? { outputCostPerMillion } : {}),
    coverageReport: values.get("coverage-report") ?? undefined
  };
}

function emptyChangeSet(root: string): GitChangeSet {
  return { repositoryRoot: root, base: null, head: null, files: [] };
}

function helpText(): string {
  return [
    "ForgeIQ v0.2.1 — AI Engineering Intelligence",
    "",
    "Usage:",
    "  forgeiq scan [--repo <path>] [--format markdown|json] [--out <path>] [--max-files <n>] [--cache-dir <path>] [--no-cache]",
    "  forgeiq analyze [--repo <path>] [--base <ref> --head <ref>] [--format markdown|json] [--out <path>]",
    "  forgeiq review [--repo <path>] [--base <ref> --head <ref>] [--ai --model <model>] [--api-key-env OPENAI_API_KEY] [--base-url <url>] [--max-model-calls 1..5]",
    "  forgeiq github-pr --owner <owner> --repository <repo> --pull <number> [--token-env GITHUB_TOKEN] [--format markdown|json] [--out <path>]",
    "  forgeiq coverage [--coverage-report <path>]",
    "",
    "AI review configuration:",
    "  --ai                       Enable live specialist model review (off by default).",
    "  --model <name>             Model identifier; may also be set with FORGEIQ_MODEL.",
    "  --api-key-env <name>       Environment variable holding the API key (default OPENAI_API_KEY).",
    "  --base-url <url>           OpenAI-compatible API root (default https://api.openai.com/v1).",
    "  --max-model-calls <n>      Specialist pass limit, 1–5 (default 5).",
    "  --timeout-ms <n>           Per-request timeout, 1000–180000 (default 45000).",
    "  --max-retries <n>          Retry limit, 0–5 (default 2).",
    "  --max-output-tokens <n>    Maximum model output tokens, 128–16000 (default 2500).",
    "  --structured-output <v>    json_schema (default) or json_object.",
    "  --input-cost-per-1m <usd>  Optional input-token price per million tokens.",
    "  --output-cost-per-1m <usd> Optional output-token price per million tokens.",
    "",
    "Coverage configuration:",
    "  --coverage-report <path>   Path to coverage report (LCOV or Istanbul JSON).",
    "",
    "Security: API keys are read from environment variables, never CLI values or report files.",
    "The review engine validates each model finding against changed lines and exact source evidence.",
    ""
  ].join("\n");
}

async function run(options: CliOptions): Promise<void> {
  if (options.command === "github-pr") {
    const token = process.env[options.tokenEnv];
    if (!token) throw new Error(`Environment variable ${options.tokenEnv} is not set.`);
    const snapshot = await fetchGitHubPullRequest({ owner: options.owner!, repository: options.repository!, pullNumber: options.pullNumber!, token });
    const output = options.format === "json" ? `${JSON.stringify(snapshot, null, 2)}\n` : renderGitHubPullRequestMarkdown(snapshot);
    if (options.out) {
      await writeFile(options.out, output, "utf8");
      process.stdout.write(`Wrote ${options.format} GitHub pull-request snapshot to ${options.out}\n`);
    } else process.stdout.write(output);
    return;
  }

  if (options.command === "coverage") {
    const resolvedPath = path.resolve(options.coverageReport ?? process.env.FORGEIQ_COVERAGE_REPORT ?? "");
    const coverageReport = await readCoverageReport(resolvedPath);
    const markdown = renderCoverageMarkdown(coverageReport);
    process.stdout.write(markdown);
    return;
  }

  const changes = options.command === "analyze" || options.command === "review"
    ? await readGitChanges(options.repo, { ...(options.base ? { base: options.base } : {}), ...(options.head ? { head: options.head } : {}) })
    : null;
  const scanRoot = changes?.repositoryRoot ?? options.repo;
  const index = await scanRepository(scanRoot, {
    maxFiles: options.maxFiles,
    cache: !options.noCache,
    ...(options.cacheDirectory ? { cacheDirectory: options.cacheDirectory } : {})
  });
  const effectiveChanges = changes ?? emptyChangeSet(index.root);
  const provider = options.ai
    ? (() => {
        const apiKey = process.env[options.apiKeyEnv];
        if (!apiKey) throw new Error(`Environment variable ${options.apiKeyEnv} is not set. Set it in your shell or secret manager; do not pass API keys as command-line arguments.`);
        return new OpenAICompatibleReviewProvider({
          apiKey,
          model: options.model!,
          ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
          timeoutMs: options.timeoutMs,
          maxRetries: options.maxRetries,
          maxOutputTokens: options.maxOutputTokens,
          structuredOutput: options.structuredOutput,
          ...(options.inputCostPerMillion !== undefined && options.outputCostPerMillion !== undefined
            ? { pricing: { inputUsdPerMillion: options.inputCostPerMillion, outputUsdPerMillion: options.outputCostPerMillion } }
            : {})
        });
      })()
    : undefined;
  let output: string;
  if (options.command === "review") {
    const report = await reviewRepository(index, effectiveChanges, {
      ...(options.minSeverity ? { minSeverity: options.minSeverity } : {}),
      maxModelCalls: options.maxModelCalls,
      ...(provider ? { provider } : {})
    });
    output = options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : renderCodeReviewMarkdown(report as Awaited<ReturnType<typeof reviewRepository>>);
  } else {
    const report = await createRepositoryContextReport(index, effectiveChanges);
    output = options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : renderMarkdownReport(report as Awaited<ReturnType<typeof createRepositoryContextReport>>);
  }

  if (options.out) {
    await writeFile(options.out, output, "utf8");
    process.stdout.write(`Wrote ${options.format} report to ${options.out}\n`);
  } else process.stdout.write(output);
}

async function main(): Promise<void> {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    await run(options);
  } catch (error) {
    if (error instanceof Error && error.message === "HELP") {
      process.stdout.write(helpText());
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`forgeiq: ${message}\n\n${helpText()}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
