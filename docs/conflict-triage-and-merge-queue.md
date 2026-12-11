# Automated Conflict Triage & GitHub Merge Queue

This document describes the organization-wide conflict triage workflow and GitHub Merge Queue configuration for `superhypersource` repositories (`repostitch`, `hypergit`, `super-cli`, and `devstack-box`).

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

All four repositories' `.github/workflows/ci.yml` workflows include the `merge_group:` trigger so GitHub Merge Queue validates combined commits before merging into `main`.

To apply or update the `main` branch protection and Merge Queue ruleset across all four repositories idempotently:

```bash
# Preview the ruleset payloads without mutating GitHub:
node scripts/configure-merge-queue.mjs --dry-run

# Apply rulesets using an org/repo admin token:
GITHUB_TOKEN=<admin-token> node scripts/configure-merge-queue.mjs
```

The script automatically verifies that `devstack-box` has a passing `verify` check run on `main` before enforcing required status checks in its Merge Queue ruleset.
