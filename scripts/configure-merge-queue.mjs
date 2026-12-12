#!/usr/bin/env node
/**
 * Idempotently configures GitHub Branch Protection + Merge Queue rulesets on `main`
 * across all superhypersource repositories defined in `rulesets/main-merge-queue.json`.
 *
 * Usage:
 *   node scripts/configure-merge-queue.mjs --dry-run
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
 * Verify that all required status checks have a passing check run on `main`
 * before enforcing them in branch protection / Merge Queue.
 */
export async function verifyPassingMainChecks({ owner, repo, requiredChecks, request }) {
  const data = await request(
    'GET',
    `/repos/${owner}/${repo}/commits/main/check-runs?per_page=100`,
  );
  const runs = Array.isArray(data?.check_runs) ? data.check_runs : [];
  const missingOrFailing = [];

  for (const checkName of requiredChecks) {
    const matching = runs.find(
      (run) => run.name === checkName && run.status === 'completed' && run.conclusion === 'success',
    );
    if (!matching) {
      missingOrFailing.push(checkName);
    }
  }

  return {
    ok: missingOrFailing.length === 0,
    missingOrFailing,
  };
}

export async function applyMergeQueueRulesets({
  config,
  dryRun = false,
  request,
}) {
  const results = [];

  for (const repoConfig of config.repositories) {
    const payload = buildRulesetPayload(config, repoConfig);
    if (dryRun) {
      results.push({
        repository: `${config.organization}/${repoConfig.name}`,
        action: 'dry-run',
        required_status_checks: repoConfig.required_status_checks,
        merge_method: config.merge_queue.merge_method,
        payload,
      });
      continue;
    }

    if (repoConfig.require_passing_main_ci_preflight) {
      const preflight = await verifyPassingMainChecks({
        owner: config.organization,
        repo: repoConfig.name,
        requiredChecks: repoConfig.required_status_checks,
        request,
      });
      if (!preflight.ok) {
        throw new Error(
          `Preflight failed for ${config.organization}/${repoConfig.name}: ` +
            `missing passing check run(s) on main: ${preflight.missingOrFailing.join(', ')}. ` +
            `Merge the CI workflow to main and verify it passes before enforcing Merge Queue.`,
        );
      }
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
  const dryRun = process.argv.includes('--dry-run');
  const config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));

  if (!dryRun && !process.env.GITHUB_TOKEN) {
    console.error('GITHUB_TOKEN with repository administration permissions is required (or pass --dry-run).');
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

  const results = await applyMergeQueueRulesets({ config, dryRun, request });
  console.log(JSON.stringify(results, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[configure-merge-queue] Error:', err.message);
    process.exit(1);
  });
}
