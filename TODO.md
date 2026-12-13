# TypeScript Monorepo Implementation TODO

Implementation roadmap for the unified AI code reviewer, coverage intelligence, and coding agent. Tasks are grouped by delivery area; prerequisites show the actual dependency order. Start with the monorepo foundation, then work on independent tasks in parallel where practical.

## Foundation and repository intelligence

- [ ] **Establish the monorepo foundation** — Set up pnpm workspaces and Turborepo, strict TypeScript configuration, package exports, lint/test standards, CI, Docker, and PostgreSQL development infrastructure. **Done when:** clean workspace build and baseline checks pass.
- [ ] **Define shared core contracts** — Create domain types, versioned and validated API/event contracts, shared errors, configuration, and logging packages. Keep core independent of application and feature modules. **Depends on:** monorepo foundation.
- [ ] **Build repository and diff ingestion** — Implement Git provider interfaces and an initial GitHub integration, repository/version handling, webhook verification, and pull-request diff processing. Respect least-privilege permissions. **Depends on:** shared core contracts.
- [ ] **Index repository code structure** — Build TypeScript/JavaScript parsing, AST and symbol indexing, import/dependency relationships, and versioned repository indexes. Start with TypeScript and JavaScript. **Depends on:** repository and diff ingestion.
- [ ] **Retrieve repository context** — Use diff symbols, index relationships, tests, configuration, history, and repository rules to retrieve relevant context for review, coverage, and agent workflows. **Depends on:** repository indexing.

## Controlled execution and AI code review

- [ ] **Establish controlled code execution** — Define the explicit agent tool interface and implement isolated workspaces/runners with filesystem and command allowlists, network disabled by default, resource/time limits, and no host credentials or Docker socket exposure. **Depends on:** shared core contracts.
- [ ] **Add deterministic review checks** — Integrate TypeScript, lint, dependency, security, and relevant test checks into the review workflow; report results as structured evidence rather than treating checks as unverified AI findings. **Depends on:** shared core contracts; repository and diff ingestion.
- [ ] **Implement the AI review pipeline** — Analyze PR diffs with specialized correctness, security, performance, architecture, testing, TypeScript, and documentation reviewers using shared repository context. Emit typed findings with evidence, location, severity, confidence, impact, and remediation. **Depends on:** shared core contracts; repository context; deterministic review checks.
- [ ] **Validate and reconcile review findings** — Validate finding evidence, locations, severity, confidence, and duplicates; reconcile findings across files and remove unsupported assertions before publication. **Depends on:** AI review pipeline.
- [ ] **Publish actionable GitHub reviews** — Post review summaries, validated inline findings, suggested patches, and status checks; handle updated commits and reconcile prior findings without duplicate comments. **Depends on:** repository and diff ingestion; finding validation.

## Coverage intelligence

- [ ] **Ingest test coverage reports** — Detect supported Vitest/Jest setups and ingest LCOV/Istanbul and applicable Node.js or Playwright reports with clear unsupported/invalid report errors. **Depends on:** shared core contracts.
- [ ] **Measure changed-line coverage** — Map PR changed executable lines to coverage data and report changed-line coverage separately from overall repository coverage, including accurate treatment of unmapped and non-executable lines. **Depends on:** coverage ingestion; repository and diff ingestion.
- [ ] **Map source files to tests** — Build source-to-test relationships from runtime coverage, test discovery, imports, and dependency relationships; present mappings with traceable evidence. **Depends on:** coverage ingestion; repository indexing.
- [ ] **Generate and validate missing tests** — Identify meaningful uncovered branches, generate tests matching repository conventions, run them in isolation, verify relevant failure behavior, and measure coverage and mutation-score improvement before proposing tests. **Depends on:** test mapping; controlled execution; repository context.

## Coding agent

- [ ] **Integrate coding-agent foundations** — Assess and reuse existing task planning, tool policy, sandbox execution, patch validation, and benchmark capabilities behind `packages/agent` interfaces; avoid duplicating a runtime where existing foundations fit. **Depends on:** controlled execution; monorepo foundation.
- [ ] **Implement the coding-agent workflow** — Implement task planning, repository research, explicit permission-checked tools, task/repository/team memory with version references, patch generation, debugging/recovery, and human approval. Agent execution must use the controlled runner. **Depends on:** agent foundations; controlled execution; repository context.
- [ ] **Verify proposed agent patches** — Run focused tests, lint, typecheck, build, coverage where relevant, and a complete-diff review; retain execution history and present verified patch artifacts for human approval without autonomous merging. **Depends on:** coding-agent workflow; generated-test validation; finding validation.

## Product integration and release

- [ ] **Expose versioned workflow APIs** — Implement typed REST endpoints for repositories, reviews, findings, coverage, agent tasks, approval/cancellation, and analytics, plus typed webhook/event workflows and durable task state. **Depends on:** agent patch verification; changed-line coverage; GitHub review publishing.
- [ ] **Build quality evaluation benchmarks** — Create human-reviewed golden datasets and regression benchmarks for review precision/recall, false positives, evidence, coverage accuracy, test mapping/mutation, agent task success, patch validity, reliability, latency, and cost. **Depends on:** agent patch verification; generated-test validation; GitHub review publishing.
- [ ] **Harden tenant and platform security** — Implement tenant isolation, RBAC, secret redaction, encryption/retention controls, audit trails, prompt-injection defenses, webhook validation, and security tests; verify unauthorized execution remains zero. **Depends on:** agent patch verification; controlled execution; workflow APIs.
- [ ] **Build engineering workflow dashboards** — Create workflow-focused views for repository health, reviews/findings, coverage trends and gaps, agent task plans/execution/diffs/approvals, integrations, security, usage, and costs. **Depends on:** workflow APIs.
- [ ] **Prepare the integrated production release** — Deploy the modular monolith and separately scalable workers with observability, alerts, reliability and cost controls; validate release gates against benchmark targets and document operational procedures and API/security guidance. **Depends on:** evaluation benchmarks; tenant/platform security; dashboards.
