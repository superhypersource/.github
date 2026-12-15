#!/usr/bin/env node
/**
 * Idempotently configures GitHub Branch Protection + Merge Queue rulesets on `main`
 * across all superhypersource repositories defined in `rulesets/main-merge-queue.json`.
 *
 * Usage:
 *   node scripts/configure-merge-queue.mjs --dry-run
 *   GITHUB_TOKEN=<readonly-token> node scripts/configure-merge-queue.mjs --dry-run --verify-live
 *   GITHUB_TOKEN=<admin-token> node scripts/configure-merge-queue.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '../rulesets/main-merge-queue.json');

/**
 * Build the GitHub Repository Ruleset API payload for a single repository.
 */
export function buildRulesetPayload(config, repoConfig) {
  return {
    name: config.ruleset_name,
    target: 'branch',
    enforcement: config.enforcement || 'active',
    conditions: {
      ref_name: {
        include: [config.target_branch || 'refs/heads/main'],
        exclude: [],
      },
    },
    rules: [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: false,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: false,
        },
      },
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          do_not_enforce_on_create: false,
          required_status_checks: repoConfig.required_status_checks.map((context) => ({
            context,
          })),
        },
      },
      {
        type: 'merge_queue',
        parameters: {
          merge_method: config.merge_queue.merge_method,
          grouping_strategy: config.merge_queue.grouping_strategy,
          check_response_timeout_minutes: config.merge_queue.check_response_timeout_minutes,
          min_entries_to_merge: config.merge_queue.min_entries_to_merge,
          min_entries_to_merge_wait_minutes: config.merge_queue.min_entries_to_merge_wait_minutes,
          max_entries_to_build: config.merge_queue.max_entries_to_build,
          max_entries_to_merge: config.merge_queue.max_entries_to_merge,
        },
      },
    ],
  };
}

/**
 * Check whether a GitHub Actions workflow YAML file defines a `merge_group` trigger under `on:`.
 */
export function hasMergeGroupTrigger(workflowYaml) {
  if (typeof workflowYaml !== 'string' || !workflowYaml.trim()) {
    return false;
  }

  const lines = workflowYaml.split(/\r?\n/);
  let inOnBlock = false;
  let onIndent = -1;
  let childIndent = null;

  for (const rawLine of lines) {
    const withoutComment = rawLine.replace(/#.*$/, '');
    if (!withoutComment.trim()) {
      continue;
    }

    const indent = withoutComment.length - withoutComment.trimStart().length;
    const trimmed = withoutComment.trim();

    if (!inOnBlock) {
      const onMatch = trimmed.match(/^['"]?on['"]?\s*:(.*)$/);
      if (onMatch && indent === 0) {
        const inlineValue = onMatch[1].trim();
        if (inlineValue) {
          if (inlineValue.startsWith('[') && inlineValue.endsWith(']')) {
            const items = inlineValue
              .slice(1, -1)
              .split(',')
              .map((item) => item.trim().replace(/^['"]|['"]$/g, ''));
            return items.includes('merge_group');
          }
          return inlineValue.replace(/^['"]|['"]$/g, '') === 'merge_group';
        }
        inOnBlock = true;
        onIndent = indent;
        childIndent = null;
      }
      continue;
    }

    if (indent <= onIndent) {
      break;
    }

    if (childIndent === null) {
      childIndent = indent;
    }

    if (indent === childIndent) {
      if (
        /^['"]?merge_group['"]?\s*:/.test(trimmed) ||
        /^-\s*['"]?merge_group['"]?\s*$/.test(trimmed)
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Extract the numeric GitHub Actions workflow run ID from a check run details_url or html_url.
 */
export function extractWorkflowRunId(url) {
  if (typeof url !== 'string') {
    return null;
  }
  const match = url.match(/\/actions\/runs\/(\d+)/);
  return match ? Number(match[1]) : null;
}

function decodeWorkflowContent(contentResponse) {
  if (typeof contentResponse?.content !== 'string') {
    return null;
  }
  if (contentResponse.encoding === 'base64') {
    return Buffer.from(contentResponse.content, 'base64').toString('utf8');
  }
  return contentResponse.content;
}

/**
 * Verify that `.github/workflows/ci.yml` on `main` defines a `merge_group:` trigger
 * and that all required status checks have a passing check run on `main` emitted by
 * `ci.yml` (rejecting push-only false positives such as `build` from `pages.yml`).
 */
export async function verifyPassingMainChecks({ owner, repo, requiredChecks, request }) {
  const workflowFile = await request(
    'GET',
    `/repos/${owner}/${repo}/contents/.github/workflows/ci.yml?ref=main`,
  );
  const workflowYaml = decodeWorkflowContent(workflowFile);
  const missingMergeGroup = !hasMergeGroupTrigger(workflowYaml);

  const ciRunsData = await request(
    'GET',
    `/repos/${owner}/${repo}/actions/workflows/ci.yml/runs?branch=main&per_page=20`,
  );
  const ciWorkflowRuns = Array.isArray(ciRunsData?.workflow_runs) ? ciRunsData.workflow_runs : [];
  const ciRunIds = new Set(ciWorkflowRuns.map((run) => run?.id).filter((id) => Number.isFinite(id)));

  const data = await request(
    'GET',
    `/repos/${owner}/${repo}/commits/main/check-runs?per_page=100`,
  );
  const runs = Array.isArray(data?.check_runs) ? data.check_runs : [];
  const missingOrFailing = [];
  const nonCiChecks = [];

  for (const checkName of requiredChecks) {
    const passingNamedRuns = runs.filter(
      (run) => run.name === checkName && run.status === 'completed' && run.conclusion === 'success',
    );
    const matchingCiRun = passingNamedRuns.find((run) => {
      const runId = extractWorkflowRunId(run.details_url || run.html_url);
      return runId !== null && ciRunIds.has(runId);
    });

    if (!matchingCiRun) {
      missingOrFailing.push(checkName);
      if (passingNamedRuns.length > 0) {
        nonCiChecks.push(checkName);
      }
    }
  }

  const errors = [];
  if (missingMergeGroup) {
    errors.push('.github/workflows/ci.yml on main is missing the merge_group: trigger');
  }
  if (nonCiChecks.length > 0) {
    errors.push(`non-CI / push-only check run(s) rejected: ${nonCiChecks.join(', ')}`);
  }
  if (missingOrFailing.length > 0) {
    errors.push(`missing passing CI check run(s) on main: ${missingOrFailing.join(', ')}`);
  }

  return {
    ok: !missingMergeGroup && missingOrFailing.length === 0,
    missingMergeGroup,
    missingOrFailing,
    nonCiChecks,
    errors,
  };
}

export async function applyMergeQueueRulesets({
  config,
  dryRun = false,
  verifyLive = false,
  request,
}) {
  const shouldPreflight = !dryRun || verifyLive;
  const preflightByRepo = new Map();
  const failures = [];

  // Phase 1: Validate every repository in the manifest before sending any ruleset write request.
  if (shouldPreflight) {
    for (const repoConfig of config.repositories) {
      if (!verifyLive && !repoConfig.require_passing_main_ci_preflight) {
        continue;
      }
      try {
        const preflight = await verifyPassingMainChecks({
          owner: config.organization,
          repo: repoConfig.name,
          requiredChecks: repoConfig.required_status_checks,
          request,
        });
        preflightByRepo.set(repoConfig.name, preflight);
        if (!preflight.ok) {
          failures.push(
            `Preflight failed for ${config.organization}/${repoConfig.name}: ${preflight.errors.join('; ')}.`,
          );
        }
      } catch (err) {
        failures.push(
          `Preflight failed for ${config.organization}/${repoConfig.name}: ${err.message}`,
        );
      }
    }

    if (failures.length > 0) {
      throw new Error(
        `${failures.join('\n')}\n` +
          `No rulesets were created or updated. Merge the CI workflow to main and verify all required CI checks pass before enforcing Merge Queue.`,
      );
    }
  }

  // Phase 2: Emit dry-run payloads or apply rulesets idempotently across all repositories.
  const results = [];

  for (const repoConfig of config.repositories) {
    const payload = buildRulesetPayload(config, repoConfig);
    if (dryRun) {
      results.push({
        repository: `${config.organization}/${repoConfig.name}`,
        action: 'dry-run',
        required_status_checks: repoConfig.required_status_checks,
        merge_method: config.merge_queue.merge_method,
        ...(verifyLive ? { preflight: preflightByRepo.get(repoConfig.name) } : {}),
        payload,
      });
      continue;
    }

    const existingRulesets = await request(
      'GET',
      `/repos/${config.organization}/${repoConfig.name}/rulesets`,
    );
    const existing = Array.isArray(existingRulesets)
      ? existingRulesets.find((r) => r.name === config.ruleset_name)
      : null;

    if (existing) {
      await request(
        'PUT',
        `/repos/${config.organization}/${repoConfig.name}/rulesets/${existing.id}`,
        payload,
      );
      results.push({
        repository: `${config.organization}/${repoConfig.name}`,
        action: 'updated',
        ruleset_id: existing.id,
      });
    } else {
      const created = await request(
        'POST',
        `/repos/${config.organization}/${repoConfig.name}/rulesets`,
        payload,
      );
      results.push({
        repository: `${config.organization}/${repoConfig.name}`,
        action: 'created',
        ruleset_id: created?.id ?? null,
      });
    }
  }

  return results;
}

async function main() {
  const verifyLive = process.argv.includes('--verify-live');
  const dryRun = process.argv.includes('--dry-run') || verifyLive;
  const config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));

  if (!dryRun && !process.env.GITHUB_TOKEN) {
    console.error('GITHUB_TOKEN with repository administration permissions is required (or pass --dry-run).');
    process.exit(1);
  }

  if (verifyLive && !process.env.GITHUB_TOKEN) {
    console.error('GITHUB_TOKEN (read-only is sufficient for --verify-live) is required when using --verify-live.');
    process.exit(1);
  }

  const token = process.env.GITHUB_TOKEN || '';
  const request = async (method, apiPath, body) => {
    const res = await fetch(`https://api.github.com${apiPath}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'superhypersource-merge-queue-config',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      throw new Error(`GitHub API ${method} ${apiPath} failed (${res.status}): ${text}`);
    }
    return json;
  };

  const results = await applyMergeQueueRulesets({ config, dryRun, verifyLive, request });
  console.log(JSON.stringify(results, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[configure-merge-queue] Error:', err.message);
    process.exit(1);
  });
}
