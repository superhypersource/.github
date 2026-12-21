import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  COMMENT_MARKER,
  DEFAULT_MAX_OPEN_PRS,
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
    listCommentsCalls: [],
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
      state.listCommentsCalls.push(prNumber);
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

test('pull_request run reconciles non-colliding siblings with direct conflicts or stale merge-conflict labels while skipping clean unlabeled siblings', async () => {
  const repo = createTempRepo();
  try {
    // PR #11 branches from old main and modifies server/app.mjs (will directly conflict with main)
    git(repo.work, 'checkout', '-b', 'pr-11', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'server/app.mjs'),
      'export const VERSION = "1.0-pr11";\nexport const PORT = 3000;\n',
    );
    git(repo.work, 'commit', '-am', 'PR 11 conflicting change');

    // Advance main on server/app.mjs -> PR #11 now has a direct conflict
    git(repo.work, 'checkout', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'server/app.mjs'),
      'export const VERSION = "2.0-main";\nexport const PORT = 3000;\n',
    );
    git(repo.work, 'commit', '-am', 'main change');

    // PR #10 (triggering PR) is clean and touches src/SiteHeader.tsx
    git(repo.work, 'checkout', '-b', 'pr-10', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'src/SiteHeader.tsx'),
      'export const title = "RepoStitch Next";\nexport const nav = ["Home"];\n',
    );
    git(repo.work, 'commit', '-am', 'PR 10 clean change');

    // PR #12 (non-colliding sibling) is clean against main but carries a stale merge-conflict label
    git(repo.work, 'checkout', '-b', 'pr-12', 'main');
    fs.writeFileSync(path.join(repo.work, 'README.md'), '# Test Repo\nResolved docs.\n');
    git(repo.work, 'commit', '-am', 'PR 12 clean change');

    // PR #13 (clean, unlabeled sibling) touches a brand-new file
    git(repo.work, 'checkout', '-b', 'pr-13', 'main');
    fs.writeFileSync(path.join(repo.work, 'NOTES.md'), 'Clean sibling note.\n');
    git(repo.work, 'add', 'NOTES.md');
    git(repo.work, 'commit', '-m', 'PR 13 clean sibling');

    repo.syncBare({ 10: 'pr-10', 11: 'pr-11', 12: 'pr-12', 13: 'pr-13' });

    const staleComment = {
      id: 42,
      body: `${COMMENT_MARKER}\n### Automated Conflict Triage\n\n⚠️ **Direct merge conflict with \`origin/main\`**`,
    };
    const { github, state } = createMockGitHub([
      { number: 10, title: 'Trigger PR' },
      { number: 11, title: 'Evicted conflicted sibling' },
      {
        number: 12,
        title: 'Resolved sibling with stale label',
        labels: [LABEL_MERGE_CONFLICT],
        comments: [staleComment],
      },
      { number: 13, title: 'Clean unlabeled sibling' },
    ]);

    const res = await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      eventName: 'pull_request',
      triggerPrNumber: 10,
      gitDirOverride: repo.bare,
    });

    assert.deepEqual(res.directConflictPrs, [11]);
    assert.deepEqual(res.pairwiseCollisionPrs, []);

    // Triggering PR #10 was checked and stays clean
    assert.ok(state.listCommentsCalls.includes(10));
    assert.deepEqual(state.prs.get(10).labels, []);
    assert.equal(state.comments.get(10).length, 0);

    // Non-colliding sibling PR #11 with direct conflict was reconciled
    assert.ok(state.listCommentsCalls.includes(11));
    assert.deepEqual(state.prs.get(11).labels, [LABEL_MERGE_CONFLICT]);
    assert.equal(state.comments.get(11).length, 1);
    assert.match(state.comments.get(11)[0].body, /server\/app\.mjs/);

    // Non-colliding sibling PR #12 with stale merge-conflict label was cleared
    assert.ok(state.listCommentsCalls.includes(12));
    assert.deepEqual(state.prs.get(12).labels, []);
    assert.equal(state.comments.get(12).length, 1);
    assert.match(state.comments.get(12)[0].body, /No conflicts detected/);

    // Clean, unlabeled sibling PR #13 was skipped (no listComments API call)
    assert.ok(!state.listCommentsCalls.includes(13));
    assert.deepEqual(state.prs.get(13).labels, []);
    assert.equal(state.comments.get(13).length, 0);
  } finally {
    repo.cleanup();
  }
});

test('DEFAULT_MAX_OPEN_PRS is 150 and runConflictTriage warns when open PRs reach maxOpenPrs', async () => {
  assert.equal(DEFAULT_MAX_OPEN_PRS, 150);

  const repo = createTempRepo();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    git(repo.work, 'checkout', '-b', 'pr-1', 'main');
    fs.writeFileSync(path.join(repo.work, 'README.md'), '# PR 1\n');
    git(repo.work, 'commit', '-am', 'PR 1');

    git(repo.work, 'checkout', '-b', 'pr-2', 'main');
    fs.writeFileSync(path.join(repo.work, 'NOTES.md'), 'PR 2\n');
    git(repo.work, 'add', 'NOTES.md');
    git(repo.work, 'commit', '-m', 'PR 2');

    repo.syncBare({ 1: 'pr-1', 2: 'pr-2' });

    const { github } = createMockGitHub([
      { number: 1, title: 'PR 1' },
      { number: 2, title: 'PR 2' },
    ]);

    const res = await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      maxOpenPrs: 2,
      eventName: 'push',
      gitDirOverride: repo.bare,
    });

    assert.equal(res.truncated, true);
    assert.ok(
      warnings.some((w) => w.includes('max-open-prs') && w.includes('2')),
      `Expected truncation warning, got: ${JSON.stringify(warnings)}`,
    );
  } finally {
    console.warn = originalWarn;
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

test('configure-merge-queue dry-run builds valid ruleset payloads and enforces devstack-box CI preflight', async () => {
  const config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  const dryResults = await applyMergeQueueRulesets({ config, dryRun: true });
  assert.equal(dryResults.length, 4);
  assert.deepEqual(
    dryResults.map((r) => r.repository),
    [
      'superhypersource/repostitch',
      'superhypersource/hypergit',
      'superhypersource/super-cli',
      'superhypersource/devstack-box',
    ],
  );

  for (const r of dryResults) {
    const ruleTypes = r.payload.rules.map((rule) => rule.type);
    assert.ok(ruleTypes.includes('non_fast_forward'));
    assert.ok(ruleTypes.includes('required_status_checks'));
    assert.ok(ruleTypes.includes('merge_queue'));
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
