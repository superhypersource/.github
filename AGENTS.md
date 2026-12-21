# AGENTS.md — `superhypersource/.github`

This repository defines the public GitHub organization profile, Manifesto, and shared open-design identity for **superhypersource**.

## Repository Layout

- `profile/README.md` — GitHub organization profile displayed at `https://github.com/superhypersource`.
- `MANIFESTO.md` — Canonical Super & Hyper Open-Source rules (MIT/AGPLv3 code, CC-BY-SA 4.0 `/design`, `AGENTS.md` everywhere, zero secrets).
- `SECURITY.md` — Organization-wide vulnerability reporting policy and Manifesto Section 6 security standards.
- `design/` — Open-format SVG / Penpot brand assets and canonical W3C DTCG tokens (CC-BY-SA 4.0).
- `.github/workflows/` — Versioned reusable GitHub Actions workflows (`reusable-node-ci-v1.yml`, `reusable-security-hygiene-v1.yml`, `reusable-codeql-v1.yml`, `reusable-release-v1.yml`, `reusable-conflict-triage.yml`) plus hub `ci.yml`, `codeql.yml`, and `branch-cleanup.yml`.
- `.github/dependabot.yml` — Automated monthly GitHub Actions dependency updates.
- `LICENSE` — Repository licensing (MIT for templates/docs, CC-BY-SA 4.0 for `/design`).

## Verification Commands

```bash
# Validate workflow and Dependabot YAML syntax
ruby -ryaml -e 'Dir.glob(".github/**/*.yml").each { |p| YAML.safe_load(File.read(p), aliases: true); puts "OK: #{p}" }'

# Run conflict-triage tests and ruleset manifest dry-run
node --test tests/*.test.mjs
node scripts/configure-merge-queue.mjs --dry-run

# Run Manifesto & secret checks (using sibling super-cli and hypergit checkouts)
node ../super-cli/src/cli.ts doctor --path .
node ../super-cli/src/cli.ts scan --path .
node ../hypergit/dist-cli/cli/hypergit.js secret-check --repo .
```

## Conventions & Guardrails

1. **Zero Secrets:** Never commit tokens, credentials, private URLs, `.env` files, or local machine secrets.
2. **Open Design Only:** Keep all visual assets in `design/` as SVG or `.penpot` source files under CC-BY-SA 4.0.
3. **Consistency:** Any policy change in `MANIFESTO.md` must stay aligned with `profile/README.md` and downstream repo `AGENTS.md` templates.
4. **Least-Privilege Workflows:** Keep `permissions: contents: read` at the workflow level, scope write permissions strictly to the job that needs them, pass `workflow_call` inputs through environment variables (never raw `${{ inputs.* }}` inside `run:`), and validate enum-like parameters.

## Reusable Workflow Contract

Downstream repositories call versioned workflows from `.github/workflows/`:

- **`reusable-node-ci-v1.yml`** — Shared Node/TypeScript (and optional Rust) CI pipeline.
  - Inputs: `node-version` (default `'22'`), `install-command` (default `'npm ci'`), `cache-npm` (default `true`), `typecheck-command` (default `''`), `test-command` (default `'npm test'`), `build-command` (default `''`), `extra-verify-command` (default `''`), `upload-dist-artifact` (default `false`), `dist-path` (default `'dist'`), `run-rust-tests` (default `false`), `rust-working-directory` (default `'rust'`).
- **`reusable-quality-gates-v1.yml`** — Shared opt-in browser E2E (Playwright with Chromium binary caching), WCAG 2.2 AA accessibility (`@axe-core/playwright`), entry bundle byte cap, and API/CLI/MCP latency budget quality gates with automatic diagnostic artifact upload on failure.
  - Inputs: `node-version` (default `'22'`), `working-directory` (default `'.'`), `install-command` (default `'npm ci'`), `cache-npm` (default `true`), `build-command` (default `''`), `run-e2e` (default `false`), `e2e-command` (default `''`), `run-axe` (default `false`), `axe-command` (default `''`), `playwright-browsers` (default `'chromium'`), `e2e-artifact-paths` (default `playwright-report` + `test-results`), `run-bundle-budget` (default `false`), `bundle-budget-command` (default `''`), `run-latency-budget` (default `false`), `latency-budget-command` (default `''`), `budget-artifact-paths` (default `'test-results/budgets'`), `artifact-name-prefix` (default `'quality-gates'`).
- **`reusable-security-hygiene-v1.yml`** — Gitleaks secret scan, tracked `.env` file check (allowing `.env.example`, `.env.sample`, `.env.template`), personal machine path check, reusable workflow reference validation, optional `npm audit --omit=optional`, Manifesto (`super doctor` + `super scan`) gates, and `hypergit secret-check`.
  - Inputs: `run-npm-audit` (default `false`), `npm-audit-level` (`low|moderate|high|critical`, default `'critical'`), `node-version` (default `'22'`), `working-directory` (default `'.'`), `validate-workflow-refs` (default `true`), `run-manifesto-check` (default `true`), `run-secret-check` (default `true`), `super-cli-ref` (default `'main'`), `hypergit-ref` (default `'main'`).
- **`reusable-codeql-v1.yml`** — Shared CodeQL static analysis workflow with job-scoped `security-events: write`.
- **`reusable-release-v1.yml`** — Shared tag-driven (`v*`) GitHub Release workflow with `SHA256SUMS.txt` and SLSA build provenance attestations.
- **`reusable-conflict-triage.yml`** — Shared read-only `git merge-tree` conflict triage workflow.

### Versioning & Pinning Guidance

- Keep `*-v1.yml` inputs backwards-compatible on `main`; introduce breaking input or behavior changes as a new `*-v2.yml` file.
- Before modifying reusable workflows on `main`, validate YAML syntax and test against downstream caller inputs.
- For strict immutability, callers may pin workflows to a published immutable release tag (e.g., `@v1.0.0`) or full 40-character commit SHA (`@<commit-sha>`) rather than `@main`.
