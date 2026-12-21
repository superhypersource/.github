import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  COMMENT_MARKER,
  LABEL_MERGE_CONFLICT,
  LABEL_PAIRWISE_COLLISION,
  parseMergeTreeOutput,
  renderTriageComment,
  runConflictTriage,
  simulateRepositoryConflicts,
} from '../scripts/conflict-triage.mjs';
import {
  DEFAULT_CONFIG_PATH,
  applyMergeQueueRulesets,
  buildRulesetPayload,
  extractWorkflowRunId,
  hasMergeGroupTrigger,
  verifyPassingMainChecks,
} from '../scripts/configure-merge-queue.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function createTempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-test-'));
  const work = path.join(root, 'work');
  const bare = path.join(root, 'bare.git');
  fs.mkdirSync(work);
  git(work, 'init', '-b', 'main');
  git(work, 'config', 'user.email', 'bot@superhypersource.dev');
  git(work, 'config', 'user.name', 'Test Bot');

  fs.mkdirSync(path.join(work, 'server'), { recursive: true });
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'server/app.mjs'), 'export const VERSION = "1.0.0";\nexport const PORT = 3000;\n');
  fs.writeFileSync(path.join(work, 'src/SiteHeader.tsx'), 'export const title = "RepoStitch";\nexport const nav = ["Home"];\n');
  fs.writeFileSync(path.join(work, 'README.md'), '# Test Repo\n');

  git(work, 'add', '.');
  git(work, 'commit', '-m', 'initial commit');

  return {
    root,
    work,
    bare,
    syncBare(prBranchMap) {
      fs.rmSync(bare, { recursive: true, force: true });
      git(root, 'clone', '--bare', work, bare);
      // Mirror remote-style refs expected by conflict-triage.mjs
      git(root, '--git-dir', bare, 'update-ref', 'refs/remotes/origin/main', 'refs/heads/main');
      for (const [prNum, branchName] of Object.entries(prBranchMap)) {
        git(root, '--git-dir', bare, 'update-ref', `refs/triage/pr-${prNum}`, `refs/heads/${branchName}`);
      }
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function createMockGitHub(initialPrs) {
  const state = {
    ensuredLabels: [],
    prs: new Map(),
    comments: new Map(),
    nextCommentId: 100,
    apiCalls: [],
  };

  for (const pr of initialPrs) {
    state.prs.set(pr.number, {
      number: pr.number,
      title: pr.title || `PR #${pr.number}`,
      labels: [...(pr.labels || [])],
    });
    state.comments.set(pr.number, [...(pr.comments || [])]);
  }

  const github = {
    async listOpenPullRequests() {
      return Array.from(state.prs.values()).map((pr) => ({
        number: pr.number,
        title: pr.title,
        labels: pr.labels.map((name) => ({ name })),
      }));
    },
    async ensureLabel(def) {
      state.ensuredLabels.push(def.name);
    },
    async addLabels(prNumber, labels) {
      state.apiCalls.push({ op: 'addLabels', prNumber, labels });
      const pr = state.prs.get(prNumber);
      for (const l of labels) {
        if (!pr.labels.includes(l)) pr.labels.push(l);
      }
    },
    async removeLabel(prNumber, labelName) {
      state.apiCalls.push({ op: 'removeLabel', prNumber, labelName });
      const pr = state.prs.get(prNumber);
      pr.labels = pr.labels.filter((l) => l !== labelName);
    },
    async listComments(prNumber) {
      return state.comments.get(prNumber).map((c) => ({ ...c }));
    },
    async createComment(prNumber, body) {
      state.apiCalls.push({ op: 'createComment', prNumber });
      const comment = { id: state.nextCommentId++, body };
      state.comments.get(prNumber).push(comment);
      return comment;
    },
    async updateComment(commentId, body) {
      state.apiCalls.push({ op: 'updateComment', commentId });
      for (const list of state.comments.values()) {
        const found = list.find((c) => c.id === commentId);
        if (found) {
          found.body = body;
          return found;
        }
      }
      throw new Error(`Comment ${commentId} not found`);
    },
  };

  return { github, state };
}

test('parseMergeTreeOutput parses NUL-delimited tree OID and sorted unique filenames', () => {
  const parsed = parseMergeTreeOutput('abc123\0src/b.ts\0src/a.ts\0src/b.ts\0');
  assert.equal(parsed.treeOid, 'abc123');
  assert.deepEqual(parsed.conflictedFiles, ['src/a.ts', 'src/b.ts']);
});

test('push to main detects direct conflict, applies merge-conflict label, and resolving via git merge origin/main clears it', async () => {
  const repo = createTempRepo();
  try {
    // Create PR #15 modifying server/app.mjs
    git(repo.work, 'checkout', '-b', 'pr-15');
    fs.writeFileSync(
      path.join(repo.work, 'server/app.mjs'),
      'export const VERSION = "1.1.0-pr15";\nexport const PORT = 3000;\n',
    );
    git(repo.work, 'commit', '-am', 'PR 15 change');

    // Advance main on the same line -> direct conflict!
    git(repo.work, 'checkout', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'server/app.mjs'),
      'export const VERSION = "2.0.0-main";\nexport const PORT = 3000;\n',
    );
    git(repo.work, 'commit', '-am', 'main change');

    repo.syncBare({ 15: 'pr-15' });

    const { github, state } = createMockGitHub([{ number: 15, title: 'Backend feature' }]);

    // 1. Push to main triggers triage -> detects direct conflict
    const run1 = await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      testCommand: 'npm run check',
      eventName: 'push',
      gitDirOverride: repo.bare,
    });

    assert.deepEqual(run1.directConflictPrs, [15]);
    assert.deepEqual(state.prs.get(15).labels, [LABEL_MERGE_CONFLICT]);
    assert.equal(state.comments.get(15).length, 1);

    const comment1 = state.comments.get(15)[0].body;
    assert.match(comment1, new RegExp(COMMENT_MARKER));
    assert.match(comment1, /server\/app\.mjs/);
    assert.match(comment1, /git fetch origin/);
    assert.match(comment1, /git merge origin\/main/);
    assert.match(comment1, /npm run check/);
    assert.match(comment1, /git push/);
    // Guardrail: never suggest force push or rebase
    assert.doesNotMatch(comment1, /git push --force|git rebase/);

    // 2. Re-running with same state is idempotent (no duplicate comment, no redundant PATCH)
    const callCountBefore = state.apiCalls.length;
    await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      testCommand: 'npm run check',
      eventName: 'push',
      gitDirOverride: repo.bare,
    });
    assert.equal(state.comments.get(15).length, 1);
    assert.equal(state.apiCalls.length, callCountBefore);

    // 3. Contributor resolves conflict cleanly using `git merge main` (non-destructive merge commit)
    git(repo.work, 'checkout', 'pr-15');
    try {
      git(repo.work, 'merge', 'main');
    } catch {
      // Expected merge conflict
    }
    fs.writeFileSync(
      path.join(repo.work, 'server/app.mjs'),
      'export const VERSION = "2.0.0-main+pr15";\nexport const PORT = 3000;\n',
    );
    git(repo.work, 'add', 'server/app.mjs');
    git(repo.work, 'commit', '-m', 'Merge main into pr-15');

    repo.syncBare({ 15: 'pr-15' });

    const run3 = await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      testCommand: 'npm run check',
      eventName: 'pull_request',
      triggerPrNumber: 15,
      gitDirOverride: repo.bare,
    });

    assert.deepEqual(run3.directConflictPrs, []);
    assert.deepEqual(state.prs.get(15).labels, []);
    assert.equal(state.comments.get(15).length, 1);
    assert.match(state.comments.get(15)[0].body, /No conflicts detected/);
  } finally {
    repo.cleanup();
  }
});

test('two sibling PRs editing the same lines both receive pairwise-collision label and sticky comments', async () => {
  const repo = createTempRepo();
  try {
    // PR #17 edits src/SiteHeader.tsx
    git(repo.work, 'checkout', '-b', 'pr-17', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'src/SiteHeader.tsx'),
      'export const title = "RepoStitch Pro";\nexport const nav = ["Home"];\n',
    );
    git(repo.work, 'commit', '-am', 'PR 17 header');

    // PR #21 edits the exact same line in src/SiteHeader.tsx
    git(repo.work, 'checkout', '-b', 'pr-21', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'src/SiteHeader.tsx'),
      'export const title = "RepoStitch Studio";\nexport const nav = ["Home"];\n',
    );
    git(repo.work, 'commit', '-am', 'PR 21 header');

    // PR #22 edits an unrelated file README.md
    git(repo.work, 'checkout', '-b', 'pr-22', 'main');
    fs.writeFileSync(path.join(repo.work, 'README.md'), '# Test Repo\nUpdated docs.\n');
    git(repo.work, 'commit', '-am', 'PR 22 docs');

    repo.syncBare({ 17: 'pr-17', 21: 'pr-21', 22: 'pr-22' });

    const { github, state } = createMockGitHub([
      { number: 17, title: 'Header A' },
      { number: 21, title: 'Header B' },
      { number: 22, title: 'Docs' },
    ]);

    // Triggered by pull_request event on PR #21 -> should label BOTH #21 and sibling #17!
    const res = await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      eventName: 'pull_request',
      triggerPrNumber: 21,
      gitDirOverride: repo.bare,
    });

    assert.deepEqual(res.directConflictPrs, []);
    assert.deepEqual(res.pairwiseCollisionPrs, [17, 21]);
    assert.deepEqual(state.prs.get(17).labels, [LABEL_PAIRWISE_COLLISION]);
    assert.deepEqual(state.prs.get(21).labels, [LABEL_PAIRWISE_COLLISION]);
    assert.deepEqual(state.prs.get(22).labels, []);
    assert.equal(state.comments.get(22).length, 0);

    assert.match(state.comments.get(17)[0].body, /#21/);
    assert.match(state.comments.get(17)[0].body, /src\/SiteHeader\.tsx/);
    assert.match(state.comments.get(21)[0].body, /#17/);
    assert.match(state.comments.get(21)[0].body, /src\/SiteHeader\.tsx/);
  } finally {
    repo.cleanup();
  }
});

test('direct conflict with main on PR A does not cause false-positive pairwise collision with unrelated PR B', () => {
  const repo = createTempRepo();
  try {
    // PR #1 branches from old main and touches server/app.mjs
    git(repo.work, 'checkout', '-b', 'pr-1', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'server/app.mjs'),
      'export const VERSION = "1.0-pr1";\nexport const PORT = 3000;\n',
    );
    git(repo.work, 'commit', '-am', 'PR 1 change');

    // main advances on server/app.mjs
    git(repo.work, 'checkout', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'server/app.mjs'),
      'export const VERSION = "2.0-main";\nexport const PORT = 3000;\n',
    );
    git(repo.work, 'commit', '-am', 'main advance');

    // PR #2 branches from new main and only touches README.md
    git(repo.work, 'checkout', '-b', 'pr-2', 'main');
    fs.writeFileSync(path.join(repo.work, 'README.md'), '# Updated\n');
    git(repo.work, 'commit', '-am', 'PR 2 docs');

    repo.syncBare({ 1: 'pr-1', 2: 'pr-2' });

    const sim = simulateRepositoryConflicts({
      gitDir: repo.bare,
      baseRef: 'refs/remotes/origin/main',
      prs: [
        { number: 1, ref: 'refs/triage/pr-1' },
        { number: 2, ref: 'refs/triage/pr-2' },
      ],
    });

    assert.deepEqual(sim.get(1).directConflicts, ['server/app.mjs']);
    assert.deepEqual(sim.get(1).pairwiseCollisions, []);
    assert.deepEqual(sim.get(2).directConflicts, []);
    assert.deepEqual(sim.get(2).pairwiseCollisions, []);
  } finally {
    repo.cleanup();
  }
});

test('renderTriageComment never contains force push or rebase commands', () => {
  const body = renderTriageComment({
    baseBranch: 'main',
    testCommand: 'npm test',
    directConflicts: ['cli/hypergit.ts', 'package.json'],
    pairwiseCollisions: [{ prNumber: 9, files: ['cli/hypergit.ts'] }],
  });
  assert.doesNotMatch(body, /git push --force|git push -f|git rebase/);
  assert.match(body, /git fetch origin/);
  assert.match(body, /git merge origin\/main/);
  assert.match(body, /#9/);
});

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function extractJobNamesFromWorkflow(workflowPath) {
  const content = fs.readFileSync(workflowPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const jobNames = [];
  let inJobs = false;
  let currentJobIndent = null;

  for (const line of lines) {
    const cleaned = line.replace(/#.*$/, '');
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    if (!inJobs) {
      if (indent === 0 && /^jobs\s*:/.test(trimmed)) {
        inJobs = true;
      }
      continue;
    }

    if (indent === 0) break;

    if (currentJobIndent === null) {
      currentJobIndent = indent;
    }

    if (indent > currentJobIndent) {
      const nameMatch = trimmed.match(/^name\s*:\s*['"]?(.+?)['"]?\s*$/);
      if (nameMatch && indent === currentJobIndent + 2) {
        jobNames.push(nameMatch[1]);
      }
    }
  }

  return jobNames;
}

function createPassingPreflightRequest(config, overrides = {}) {
  const calls = [];
  const ciYamlWithMergeGroup = [
    'name: CI',
    'on:',
    '  push:',
    '    branches: [main]',
    '  pull_request:',
    '    branches: [main]',
    '  merge_group:',
    'permissions:',
    '  contents: read',
  ].join('\n');

  const request = async (method, apiPath, body) => {
    calls.push({ method, apiPath, body });

    const repoMatch = apiPath.match(/^\/repos\/[^/]+\/([^/]+)\/(.+)$/);
    const repoName = repoMatch ? repoMatch[1] : null;
    const repoOverride = repoName ? overrides[repoName] || {} : {};
    const repoConfig = config.repositories.find((r) => r.name === repoName);
    const ciRunId = repoOverride.ciRunId ?? 9001;

    if (apiPath.includes('/contents/.github/workflows/ci.yml')) {
      const yaml = repoOverride.ciYaml ?? ciYamlWithMergeGroup;
      return {
        encoding: 'base64',
        content: Buffer.from(yaml, 'utf8').toString('base64'),
      };
    }

    if (apiPath.includes('/actions/workflows/ci.yml/runs')) {
      if (repoOverride.ciWorkflowRuns !== undefined) {
        return { workflow_runs: repoOverride.ciWorkflowRuns };
      }
      return {
        workflow_runs: [{ id: ciRunId, status: 'completed', conclusion: 'success' }],
      };
    }

    if (apiPath.includes('/commits/main/check-runs')) {
      if (repoOverride.checkRuns !== undefined) {
        return { check_runs: repoOverride.checkRuns };
      }
      const checks = repoConfig ? repoConfig.required_status_checks : [];
      return {
        check_runs: checks.map((name, idx) => ({
          name,
          status: 'completed',
          conclusion: 'success',
          html_url: `https://github.com/superhypersource/${repoName}/actions/runs/${ciRunId}/job/${1000 + idx}`,
        })),
      };
    }

    if (method === 'GET' && apiPath.endsWith('/rulesets')) {
      return repoOverride.existingRulesets ?? [];
    }

    if (method === 'POST' && apiPath.endsWith('/rulesets')) {
      return { id: 42 };
    }

    if (method === 'PUT' && apiPath.includes('/rulesets/')) {
      return { id: 42 };
    }

    return [];
  };

  return { request, calls };
}

test('configure-merge-queue dry-run covers all 5 repositories offline with preflight enabled', async () => {
  const config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  let requestCalled = false;
  const dryResults = await applyMergeQueueRulesets({
    config,
    dryRun: true,
    request: async () => {
      requestCalled = true;
      throw new Error('Offline --dry-run must not invoke GitHub API');
    },
  });

  assert.equal(requestCalled, false);
  assert.equal(dryResults.length, 5);
  assert.deepEqual(
    dryResults.map((r) => r.repository),
    [
      'superhypersource/repostitch',
      'superhypersource/hypergit',
      'superhypersource/super-cli',
      'superhypersource/devstack-box',
      'superhypersource/.github',
    ],
  );

  for (const repoConfig of config.repositories) {
    assert.equal(
      repoConfig.require_passing_main_ci_preflight,
      true,
      `Expected require_passing_main_ci_preflight: true on ${repoConfig.name}`,
    );
  }

  for (const r of dryResults) {
    const ruleTypes = r.payload.rules.map((rule) => rule.type);
    assert.ok(ruleTypes.includes('non_fast_forward'));
    assert.ok(ruleTypes.includes('required_status_checks'));
    assert.ok(ruleTypes.includes('merge_queue'));
    const rsc = r.payload.rules.find((rule) => rule.type === 'required_status_checks');
    assert.equal(rsc.parameters.strict_required_status_checks_policy, true);
  }

  const payload = buildRulesetPayload(config, config.repositories[0]);
  assert.deepEqual(payload.conditions.ref_name.include, ['refs/heads/main']);
});

test('manifest required status checks align with reusable workflow job names and .github ci.yml', () => {
  const config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  const nodeReusableJobs = extractJobNamesFromWorkflow(
    path.join(REPO_ROOT, '.github/workflows/reusable-node-ci-v1.yml'),
  );
  const securityReusableJobs = extractJobNamesFromWorkflow(
    path.join(REPO_ROOT, '.github/workflows/reusable-security-hygiene-v1.yml'),
  );
  const dotGithubDirectJobs = extractJobNamesFromWorkflow(
    path.join(REPO_ROOT, '.github/workflows/ci.yml'),
  );

  assert.deepEqual(nodeReusableJobs, ['Node / TypeScript verification', 'Rust cargo test']);
  assert.deepEqual(securityReusableJobs, ['Security & Manifesto Hygiene']);
  assert.deepEqual(dotGithubDirectJobs, [
    'Verify conflict-triage and ruleset scripts',
    'Validate Workflows & Hub Policy',
  ]);

  const validReusableJobNames = new Set([...nodeReusableJobs, ...securityReusableJobs]);
  const validCallerJobIds = new Set(['build', 'verify', 'security-hygiene']);

  const repostitch = config.repositories.find((r) => r.name === 'repostitch');
  assert.ok(repostitch);
  assert.ok(
    !repostitch.required_status_checks.includes('build'),
    'repostitch must not require push-only `build` check from pages.yml',
  );

  for (const repoConfig of config.repositories) {
    for (const checkName of repoConfig.required_status_checks) {
      if (repoConfig.name === '.github' && dotGithubDirectJobs.includes(checkName)) {
        continue;
      }
      const separatorIdx = checkName.indexOf(' / ');
      assert.ok(
        separatorIdx > 0,
        `Check "${checkName}" on ${repoConfig.name} must follow "<caller-job-id> / <reusable-job-name>"`,
      );
      const callerJobId = checkName.slice(0, separatorIdx);
      const reusableJobName = checkName.slice(separatorIdx + 3);
      assert.ok(
        validCallerJobIds.has(callerJobId),
        `Unexpected caller job ID "${callerJobId}" in "${checkName}" on ${repoConfig.name}`,
      );
      assert.ok(
        validReusableJobNames.has(reusableJobName),
        `Reusable job name "${reusableJobName}" in "${checkName}" not found in reusable workflows`,
      );
    }
  }
});

test('hasMergeGroupTrigger and extractWorkflowRunId handle workflow YAML and URL formats', () => {
  assert.equal(hasMergeGroupTrigger('on:\n  push:\n    branches: [main]\n  merge_group:\n'), true);
  assert.equal(hasMergeGroupTrigger('on: [push, pull_request, merge_group]\n'), true);
  assert.equal(hasMergeGroupTrigger('on:\n  - push\n  - merge_group\n'), true);
  assert.equal(hasMergeGroupTrigger('on:\n  push:\n    branches: [main]\n  # merge_group:\n'), false);
  assert.equal(hasMergeGroupTrigger('on:\n  pull_request:\n    branches: [main]\njobs:\n  merge_group:\n'), false);
  assert.equal(extractWorkflowRunId('https://github.com/superhypersource/repostitch/actions/runs/123456/job/789'), 123456);
  assert.equal(extractWorkflowRunId('https://example.com/no-run-id'), null);
});

test('verifyPassingMainChecks rejects push-only false positives (pages.yml build) and missing merge_group', async () => {
  const config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));

  // Push-only `build` from pages.yml (run ID 7777) must not satisfy CI preflight (ci.yml run ID 9001)
  const pagesFalsePositive = createPassingPreflightRequest(config, {
    repostitch: {
      ciRunId: 9001,
      checkRuns: [
        {
          name: 'build',
          status: 'completed',
          conclusion: 'success',
          html_url: 'https://github.com/superhypersource/repostitch/actions/runs/7777/job/1',
        },
      ],
    },
  });

  const pushOnlyRes = await verifyPassingMainChecks({
    owner: 'superhypersource',
    repo: 'repostitch',
    requiredChecks: ['build'],
    request: pagesFalsePositive.request,
  });
  assert.equal(pushOnlyRes.ok, false);
  assert.equal(pushOnlyRes.missingMergeGroup, false);
  assert.deepEqual(pushOnlyRes.missingOrFailing, ['build']);
  assert.deepEqual(pushOnlyRes.nonCiChecks, ['build']);

  // Missing merge_group: trigger in ci.yml fails even when all CI check runs pass
  const missingTrigger = createPassingPreflightRequest(config, {
    'super-cli': {
      ciYaml: 'name: CI\non:\n  pull_request:\n    branches: [main]\n  push:\n    branches: [main]\n',
    },
  });

  const superCliConfig = config.repositories.find((r) => r.name === 'super-cli');
  const triggerRes = await verifyPassingMainChecks({
    owner: 'superhypersource',
    repo: 'super-cli',
    requiredChecks: superCliConfig.required_status_checks,
    request: missingTrigger.request,
  });
  assert.equal(triggerRes.ok, false);
  assert.equal(triggerRes.missingMergeGroup, true);
  assert.deepEqual(triggerRes.missingOrFailing, []);
});

test('two-phase preflight failure on the last repository prevents any POST/PUT mutations on earlier repositories', async () => {
  const config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  const lastRepo = config.repositories[config.repositories.length - 1];
  assert.equal(lastRepo.name, '.github');

  const { request, calls } = createPassingPreflightRequest(config, {
    '.github': {
      checkRuns: [
        {
          name: 'Verify conflict-triage and ruleset scripts',
          status: 'completed',
          conclusion: 'failure',
          html_url: 'https://github.com/superhypersource/.github/actions/runs/9001/job/1',
        },
      ],
    },
  });

  await assert.rejects(
    () => applyMergeQueueRulesets({ config, dryRun: false, request }),
    /Preflight failed for superhypersource\/\.github/,
  );

  const writeCalls = calls.filter((c) => c.method === 'POST' || c.method === 'PUT');
  assert.equal(writeCalls.length, 0, `Expected zero POST/PUT calls, got: ${JSON.stringify(writeCalls)}`);
});

test('two-phase preflight --dry-run --verify-live validates all 5 repos without writing rulesets', async () => {
  const config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  const { request, calls } = createPassingPreflightRequest(config);

  const results = await applyMergeQueueRulesets({
    config,
    dryRun: true,
    verifyLive: true,
    request,
  });

  assert.equal(results.length, 5);
  for (const r of results) {
    assert.equal(r.action, 'dry-run');
    assert.equal(r.preflight.ok, true);
  }
  const writeCalls = calls.filter((c) => c.method === 'POST' || c.method === 'PUT');
  assert.equal(writeCalls.length, 0);

  // Full live apply after all 5 repos pass Phase 1 preflight executes 5 POST calls
  const applyMock = createPassingPreflightRequest(config);
  const applied = await applyMergeQueueRulesets({
    config,
    dryRun: false,
    request: applyMock.request,
  });
  assert.equal(applied.length, 5);
  assert.equal(applyMock.calls.filter((c) => c.method === 'POST').length, 5);
});
