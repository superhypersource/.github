# AGENTS.md — `superhypersource/.github`

This repository defines the public GitHub organization profile, Manifesto, and shared open-design identity for **superhypersource**.

## Repository Layout

- `profile/README.md` — GitHub organization profile displayed at `https://github.com/superhypersource`.
- `MANIFESTO.md` — Canonical Super & Hyper Open-Source rules (MIT/AGPLv3 code, CC-BY-SA 4.0 `/design`, `AGENTS.md` everywhere, zero secrets).
- `SECURITY.md` — Organization-wide vulnerability reporting policy and Manifesto Section 6 security standards.
- `.github/workflows/` — Versioned reusable GitHub Actions workflows (`reusable-node-ci-v1.yml`, `reusable-security-hygiene-v1.yml` with secret scanning, personal-path checks, and reusable workflow reference validation) and repo `ci.yml`.
- `design/` — Open-format SVG / Penpot brand assets (CC-BY-SA 4.0).
- `LICENSE` — Repository licensing (MIT for templates/docs, CC-BY-SA 4.0 for `/design`).

## Conventions & Guardrails

1. **Zero Secrets:** Never commit tokens, credentials, private URLs, `.env` files, or local machine secrets.
2. **Open Design Only:** Keep all visual assets in `design/` as SVG or `.penpot` source files under CC-BY-SA 4.0.
3. **Consistency:** Any policy change in `MANIFESTO.md` must stay aligned with `profile/README.md` and downstream repo `AGENTS.md` templates.
4. **Least-Privilege Workflows:** Reusable workflows must keep `permissions: contents: read`, pass `workflow_call` inputs through environment variables (never raw `${{ inputs.* }}` inside `run:`), and validate enum-like parameters.

## Reusable Workflow Contract

Downstream repositories call two versioned workflows from `.github/workflows/`:

- **`reusable-node-ci-v1.yml`** — Shared Node/TypeScript (and optional Rust) CI pipeline.
  - Inputs: `node-version` (default `'22'`), `install-command` (default `'npm ci'`), `cache-npm` (default `true`), `typecheck-command` (default `''`), `test-command` (default `'npm test'`), `build-command` (default `''`), `extra-verify-command` (default `''`), `upload-dist-artifact` (default `false`), `dist-path` (default `'dist'`), `run-rust-tests` (default `false`), `rust-working-directory` (default `'rust'`).
- **`reusable-security-hygiene-v1.yml`** — Gitleaks secret scan, tracked `.env` file check (allowing `.env.example`, `.env.sample`, `.env.template`), personal machine path check, and optional `npm audit --omit=optional`.
  - Inputs: `run-npm-audit` (default `false`), `npm-audit-level` (`low|moderate|high|critical`, default `'critical'`), `node-version` (default `'22'`), `working-directory` (default `'.'`).

### Versioning & Pinning Guidance

- Keep `*-v1.yml` inputs backwards-compatible on `main`; introduce breaking input or behavior changes as a new `*-v2.yml` file.
- Before modifying reusable workflows on `main`, validate YAML syntax and test against downstream caller inputs.
- For strict immutability, callers may pin workflows to a published immutable release tag (e.g., `@v1.0.0`) or full 40-character commit SHA (`@<commit-sha>`) rather than `@main`.
