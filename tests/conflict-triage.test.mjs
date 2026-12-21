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
} from '../scripts/configure-merge-queue.mjs';
import {
  DEFAULT_PAGES_ENV_CONFIG_PATH,
  applyPagesEnvironments,
  buildPagesEnvironmentPayload,
} from '../scripts/configure-pages-environments.mjs';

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

test('configure-merge-queue dry-run builds valid hardened ruleset payloads for all five repos and enforces CI preflight', async () => {
  const config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  const dryResults = await applyMergeQueueRulesets({ config, dryRun: true });
  assert.equal(dryResults.length, 5);
  assert.deepEqual(
    dryResults.map((r) => r.repository),
    [
      'superhypersource/.github',
      'superhypersource/repostitch',
      'superhypersource/hypergit',
      'superhypersource/super-cli',
      'superhypersource/devstack-box',
    ],
  );

  // Verify every repository enforces CI preflight on main
  for (const repoConfig of config.repositories) {
    assert.equal(repoConfig.require_passing_main_ci_preflight, true);
  }

  // Verify .github and hypergit required status checks
  const dotGithub = config.repositories.find((r) => r.name === '.github');
  assert.deepEqual(dotGithub.required_status_checks, [
    'Verify conflict-triage and ruleset scripts',
    'security-hygiene',
  ]);
  const hypergit = config.repositories.find((r) => r.name === 'hypergit');
  assert.deepEqual(hypergit.required_status_checks, ['node-checks', 'rust-tests']);

  for (const r of dryResults) {
    const ruleTypes = r.payload.rules.map((rule) => rule.type);
    assert.ok(ruleTypes.includes('deletion'));
    assert.ok(ruleTypes.includes('non_fast_forward'));
    assert.ok(ruleTypes.includes('pull_request'));
    assert.ok(ruleTypes.includes('required_status_checks'));
    assert.ok(ruleTypes.includes('merge_queue'));

    const prRule = r.payload.rules.find((rule) => rule.type === 'pull_request');
    assert.deepEqual(prRule.parameters, {
      required_approving_review_count: 1,
      dismiss_stale_reviews_on_push: true,
      require_code_owner_review: true,
      require_last_push_approval: true,
      required_review_thread_resolution: true,
    });

    const rsc = r.payload.rules.find((rule) => rule.type === 'required_status_checks');
    assert.equal(rsc.parameters.strict_required_status_checks_policy, true);
  }

  // Preflight blocks devstack-box if `verify` has not passed on main
  const devstackOnly = {
    ...config,
    repositories: config.repositories.filter((r) => r.name === 'devstack-box'),
  };
  await assert.rejects(
    () =>
      applyMergeQueueRulesets({
        config: devstackOnly,
        dryRun: false,
        request: async (method, apiPath) => {
          if (apiPath.includes('/check-runs')) {
            return { check_runs: [{ name: 'verify', status: 'completed', conclusion: 'failure' }] };
          }
          return [];
        },
      }),
    /Preflight failed for superhypersource\/devstack-box/,
  );

  // Verify buildRulesetPayload targets refs/heads/main
  const payload = buildRulesetPayload(config, config.repositories[0]);
  assert.deepEqual(payload.conditions.ref_name.include, ['refs/heads/main']);
});

test('configure-pages-environments builds reviewer-gated main-only environment payloads for all four web repos', async () => {
  const config = JSON.parse(fs.readFileSync(DEFAULT_PAGES_ENV_CONFIG_PATH, 'utf8'));
  const dryResults = await applyPagesEnvironments({ config, dryRun: true });
  assert.equal(dryResults.length, 4);
  assert.deepEqual(
    dryResults.map((r) => r.repository),
    [
      'superhypersource/devstack-box',
      'superhypersource/hypergit',
      'superhypersource/repostitch',
      'superhypersource/super-cli',
    ],
  );

  for (const r of dryResults) {
    assert.equal(r.environment, 'github-pages');
    assert.equal(r.allowed_branch, 'main');
    assert.equal(r.payload.prevent_self_review, true);
    assert.deepEqual(r.payload.deployment_branch_policy, {
      protected_branches: false,
      custom_branch_policies: true,
    });
    assert.ok(r.payload.reviewers.length >= 1);
  }

  const calls = [];
  const liveResults = await applyPagesEnvironments({
    config: { ...config, repositories: ['repostitch'] },
    dryRun: false,
    request: async (method, apiPath, body) => {
      calls.push({ method, apiPath, body });
      if (apiPath === '/orgs/superhypersource/teams/maintainers') {
        return { id: 4242, slug: 'maintainers' };
      }
      if (apiPath.endsWith('/deployment-branch-policies') && method === 'GET') {
        return { branch_policies: [] };
      }
      return {};
    },
  });

  assert.equal(liveResults.length, 1);
  assert.equal(liveResults[0].action, 'configured');
  assert.equal(liveResults[0].branch_policy_action, 'created');
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.apiPath}`),
    [
      'GET /orgs/superhypersource/teams/maintainers',
      'PUT /repos/superhypersource/repostitch/environments/github-pages',
      'GET /repos/superhypersource/repostitch/environments/github-pages/deployment-branch-policies',
      'POST /repos/superhypersource/repostitch/environments/github-pages/deployment-branch-policies',
    ],
  );
  assert.deepEqual(
    buildPagesEnvironmentPayload(config, [{ type: 'Team', id: 4242 }]).reviewers,
    [{ type: 'Team', id: 4242 }],
  );
});
