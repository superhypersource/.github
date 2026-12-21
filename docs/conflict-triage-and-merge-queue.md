# Automated Conflict Triage & GitHub Merge Queue

This document describes the organization-wide conflict triage workflow and GitHub Merge Queue configuration for all five `superhypersource` repositories (`repostitch`, `hypergit`, `super-cli`, `devstack-box`, and `.github`).

## 1. Reusable Conflict Triage Workflow

- **Definition:** `.github/workflows/reusable-conflict-triage.yml`
- **Implementation:** `scripts/conflict-triage.mjs`
- **Triggers (in each caller repository):**
  - `push` to `main`
  - `pull_request` (`opened`, `synchronize`, `reopened`) targeting `main`
- **Minimal Permissions:** `contents: read`, `pull-requests: write`, `issues: write`

### How it works

1. Initializes a temporary **bare** git repository and fetches only `origin/main` and open `refs/pull/<N>/head` refs using a single shallow fetch (falling back to full history only if a PR's merge-base is deeper than the shallow horizon). No untrusted pull request code is ever checked out or executed.
2. Runs `git merge-tree --write-tree --name-only --no-messages -z` for every open pull request against `origin/main` to detect direct conflicts.
3. Computes changed files per pull request (`git diff --name-only -z <merge-base> <pr>`) and runs pairwise `git merge-tree --write-tree` checks for sibling pull requests that touch overlapping paths.
4. Automatically adds or removes:
   - `merge-conflict` (direct conflict against `origin/main`)
   - `pairwise-collision` (conflicting edits with one or more open sibling PRs)
5. Posts or updates a single idempotent sticky comment (`<!-- conflict-triage-bot:v1 -->`) listing exact conflicting files, colliding sibling PR numbers, and non-destructive resolution steps.

## 2. Contributor Resolution Workflow (Non-Destructive)

When a pull request receives the `merge-conflict` label:

```bash
git fetch origin
git merge origin/main
# Resolve conflicts in the listed files, then stage and commit:
git add <resolved-files>
git commit
npm test
git push
```

Always use a standard merge commit and normal `git push`. Never rewrite branch history or bypass required CI checks.

## 3. Enabling GitHub Merge Queue & Branch Protection

All five repositories (`repostitch`, `hypergit`, `super-cli`, `devstack-box`, and `.github`) must define the `merge_group:` trigger in `.github/workflows/ci.yml` so GitHub Merge Queue validates combined commits before merging into `main`.

### Required Status Checks per Repository

GitHub Actions formats reusable workflow check runs as `<caller-job-id> / <reusable-job-name>` (from `reusable-node-ci-v1.yml` and `reusable-security-hygiene-v1.yml`). The manifest in `rulesets/main-merge-queue.json` enables `require_passing_main_ci_preflight: true` for all five repositories with these exact check-run names:

| Repository | Required Status Checks |
| --- | --- |
| `repostitch` | `build / Node / TypeScript verification`, `security-hygiene / Security & Manifesto Hygiene` |
| `hypergit` | `verify / Node / TypeScript verification`, `verify / Rust cargo test`, `security-hygiene / Security & Manifesto Hygiene` |
| `super-cli` | `verify / Node / TypeScript verification`, `security-hygiene / Security & Manifesto Hygiene` |
| `devstack-box` | `verify / Node / TypeScript verification`, `security-hygiene / Security & Manifesto Hygiene` |
| `.github` | `Verify conflict-triage and ruleset scripts`, `Validate Workflows & Hub Policy`, `security-hygiene / Security & Manifesto Hygiene` |

> **Note:** Never require push-only workflow jobs such as `build` from `repostitch/.github/workflows/pages.yml` — those jobs do not run on pull requests or `merge_group` events and will deadlock merges.

### Two-Phase Preflight & Rollout Commands

`scripts/configure-merge-queue.mjs` executes in two phases whenever live validation or mutation is requested:

1. **Phase 1 (Preflight across all five repositories):** Verifies that each repository's `.github/workflows/ci.yml` on `main` defines a `merge_group:` trigger and that every required check has a passing check run on `main` emitted by `ci.yml` (rejecting push-only false positives). All failures are collected before Phase 2; if any repository fails, the script exits with a full error summary and sends **zero** `POST` or `PUT` ruleset requests.
2. **Phase 2 (Apply or Dry-Run):** When all five repositories pass preflight, idempotently creates or updates the `main-branch-protection-and-merge-queue` ruleset (or prints payloads in `--dry-run --verify-live` mode without mutating GitHub).

```bash
# Offline payload preview (no GITHUB_TOKEN required; deterministic for CI):
node scripts/configure-merge-queue.mjs --dry-run

# Live preflight check across all 5 repos without mutating rulesets (read-only token):
GITHUB_TOKEN=<readonly-token> node scripts/configure-merge-queue.mjs --dry-run --verify-live

# Apply rulesets across all 5 repos after Phase 1 preflight succeeds (admin token):
GITHUB_TOKEN=<admin-token> node scripts/configure-merge-queue.mjs
```
