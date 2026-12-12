#!/usr/bin/env node
/**
 * Idempotently configures the `github-pages` deployment environment gate across
 * all superhypersource web repositories defined in `rulesets/github-pages-environments.json`.
 *
 * Requires at least one human reviewer team and restricts deployments to `main`.
 *
 * Usage:
 *   node scripts/configure-pages-environments.mjs --dry-run
 *   GITHUB_TOKEN=<admin-token> node scripts/configure-pages-environments.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PAGES_ENV_CONFIG_PATH = path.resolve(
  __dirname,
  '../rulesets/github-pages-environments.json',
);

/**
 * Build the GitHub Deployment Environment API payload for a single repository.
 */
export function buildPagesEnvironmentPayload(config, reviewers) {
  return {
    prevent_self_review: config.prevent_self_review ?? true,
    reviewers,
    deployment_branch_policy: {
      protected_branches: false,
      custom_branch_policies: true,
    },
  };
}

/**
 * Resolve organization team slugs to GitHub reviewer objects `{ type: 'Team', id }`.
 */
export async function resolveReviewerTeams({ organization, teamSlugs, request }) {
  const reviewers = [];
  for (const slug of teamSlugs) {
    const team = await request('GET', `/orgs/${organization}/teams/${encodeURIComponent(slug)}`);
    if (!team || typeof team.id !== 'number') {
      throw new Error(`Team @${organization}/${slug} could not be resolved to a numeric team ID.`);
    }
    reviewers.push({ type: 'Team', id: team.id });
  }
  return reviewers;
}

export async function applyPagesEnvironments({
  config,
  dryRun = false,
  request,
}) {
  const envName = config.environment_name || 'github-pages';
  const allowedBranch = config.allowed_branch || 'main';
  const teamSlugs = Array.isArray(config.required_reviewer_teams)
    ? config.required_reviewer_teams
    : [];

  if (teamSlugs.length === 0) {
    throw new Error('At least one team must be specified in required_reviewer_teams.');
  }

  const reviewers = dryRun
    ? teamSlugs.map((slug) => ({ type: 'Team', slug: `${config.organization}/${slug}` }))
    : await resolveReviewerTeams({
        organization: config.organization,
        teamSlugs,
        request,
      });

  const payload = buildPagesEnvironmentPayload(config, reviewers);
  const results = [];

  for (const repoName of config.repositories) {
    if (dryRun) {
      results.push({
        repository: `${config.organization}/${repoName}`,
        environment: envName,
        allowed_branch: allowedBranch,
        action: 'dry-run',
        payload,
      });
      continue;
    }

    await request(
      'PUT',
      `/repos/${config.organization}/${repoName}/environments/${encodeURIComponent(envName)}`,
      payload,
    );

    const existingPolicies = await request(
      'GET',
      `/repos/${config.organization}/${repoName}/environments/${encodeURIComponent(envName)}/deployment-branch-policies`,
    );
    const branchPolicies = Array.isArray(existingPolicies?.branch_policies)
      ? existingPolicies.branch_policies
      : [];
    const hasAllowedBranch = branchPolicies.some(
      (policy) => policy.name === allowedBranch && policy.type === 'branch',
    );

    if (!hasAllowedBranch) {
      await request(
        'POST',
        `/repos/${config.organization}/${repoName}/environments/${encodeURIComponent(envName)}/deployment-branch-policies`,
        { name: allowedBranch, type: 'branch' },
      );
    }

    results.push({
      repository: `${config.organization}/${repoName}`,
      environment: envName,
      allowed_branch: allowedBranch,
      branch_policy_action: hasAllowedBranch ? 'unchanged' : 'created',
      action: 'configured',
    });
  }

  return results;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const config = JSON.parse(fs.readFileSync(DEFAULT_PAGES_ENV_CONFIG_PATH, 'utf8'));

  if (!dryRun && !process.env.GITHUB_TOKEN) {
    console.error(
      'GITHUB_TOKEN with repository administration and read:org permissions is required (or pass --dry-run).',
    );
    process.exit(1);
  }

  const token = process.env.GITHUB_TOKEN || '';
  const request = async (method, apiPath, body) => {
    const res = await fetch(`https://api.github.com${apiPath}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'superhypersource-pages-env-config',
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

  const results = await applyPagesEnvironments({ config, dryRun, request });
  console.log(JSON.stringify(results, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[configure-pages-environments] Error:', err.message);
    process.exit(1);
  });
}
