import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  COMMENT_MARKER,
  LABEL_KEEP_OPEN,
  LABEL_MERGE_CONFLICT,
  LABEL_PAIRWISE_COLLISION,
  LABEL_QUEUE_CAPPED,
  LABEL_STALE,
  LABEL_SUPERSEDED,
  SUPERSEDED_COMMENT_MARKER,
  buildReviewOrder,
  hasHumanApproval,
  isBotPullRequest,
  isExemptFromAutomation,
  parseMergeTreeOutput,
  renderTriageComment,
  runConflictTriage,
  runStaleBotPrSweep,
  simulateRepositoryConflicts,
  validateConfig,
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
  };

  for (const pr of initialPrs) {
    state.prs.set(pr.number, {
      number: pr.number,
      node_id: pr.node_id || `PR_node_${pr.number}`,
      title: pr.title || `PR #${pr.number}`,
      labels: [...(pr.labels || [])],
      user: pr.user || null,
      draft: Boolean(pr.draft),
      state: pr.state || 'open',
      created_at: pr.created_at || null,
      updated_at: pr.updated_at || pr.created_at || null,
      reviews: [...(pr.reviews || [])],
    });
    state.comments.set(pr.number, [...(pr.comments || [])]);
  }

  const github = {
    async listOpenPullRequests() {
      return Array.from(state.prs.values())
        .filter((pr) => pr.state === 'open')
        .map((pr) => ({
          number: pr.number,
          node_id: pr.node_id,
          title: pr.title,
          labels: pr.labels.map((name) => ({ name })),
          user: pr.user,
          draft: pr.draft,
          state: pr.state,
          created_at: pr.created_at,
          updated_at: pr.updated_at,
        }));
    },
    async listReviews(prNumber) {
      return (state.prs.get(prNumber)?.reviews || []).map((r) => ({ ...r }));
    },
    async closePullRequest(prNumber) {
      state.apiCalls.push({ op: 'closePullRequest', prNumber });
      const pr = state.prs.get(prNumber);
      pr.state = 'closed';
    },
    async convertToDraft(prNumber, nodeId) {
      state.apiCalls.push({ op: 'convertToDraft', prNumber, nodeId });
      const pr = state.prs.get(prNumber);
      pr.draft = true;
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

test('isBotPullRequest and isExemptFromAutomation identify bots and protect human, approved, and keep-open PRs', () => {
  const stitchBotPr = {
    number: 94,
    user: { login: 'app/google-labs-stitch', type: 'User' },
    labels: [],
  };
  const botTypePr = {
    number: 95,
    user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
    labels: [],
  };
  const humanPr = {
    number: 96,
    user: { login: 'alice-maintainer', type: 'User' },
    labels: [],
  };
  const keepOpenBotPr = {
    number: 97,
    user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
    labels: [{ name: LABEL_KEEP_OPEN }],
  };

  assert.equal(isBotPullRequest(stitchBotPr), true);
  assert.equal(isBotPullRequest(botTypePr), true);
  assert.equal(isBotPullRequest(humanPr), false);

  assert.deepEqual(isExemptFromAutomation(stitchBotPr), { exempt: false, reason: null });
  assert.deepEqual(isExemptFromAutomation(humanPr), { exempt: true, reason: 'human-author' });
  assert.deepEqual(isExemptFromAutomation(keepOpenBotPr), { exempt: true, reason: 'keep-open' });

  // Human approval exempts a bot PR
  const approvedReviews = [
    { user: { login: 'google-labs-stitch[bot]', type: 'Bot' }, state: 'APPROVED' },
    { user: { login: 'bob-reviewer', type: 'User' }, state: 'APPROVED' },
  ];
  assert.equal(hasHumanApproval(approvedReviews), true);
  assert.deepEqual(isExemptFromAutomation(stitchBotPr, { reviews: approvedReviews }), {
    exempt: true,
    reason: 'human-approved',
  });

  // Bot-only approval does NOT count as human approval
  assert.equal(
    hasHumanApproval([{ user: { login: 'google-labs-stitch[bot]', type: 'Bot' }, state: 'APPROVED' }]),
    false,
  );

  // Human approval later overridden by CHANGES_REQUESTED is no longer approved
  const revokedReviews = [
    { user: { login: 'bob-reviewer', type: 'User' }, state: 'APPROVED' },
    { user: { login: 'bob-reviewer', type: 'User' }, state: 'CHANGES_REQUESTED' },
  ];
  assert.equal(hasHumanApproval(revokedReviews), false);
  assert.deepEqual(isExemptFromAutomation(stitchBotPr, { reviews: revokedReviews }), {
    exempt: false,
    reason: null,
  });
});

test('overlapping unapproved bot PRs automatically supersede the older PR with an audit comment and leave one active candidate', async () => {
  const repo = createTempRepo();
  try {
    // Older bot PR #94 modifies src/SiteHeader.tsx
    git(repo.work, 'checkout', '-b', 'pr-94', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'src/SiteHeader.tsx'),
      'export const title = "Telemetry v1";\nexport const nav = ["Home", "Metrics"];\n',
    );
    git(repo.work, 'commit', '-am', 'Bot PR 94');

    // Newer bot PR #95 modifies the same file 51 seconds later
    git(repo.work, 'checkout', '-b', 'pr-95', 'main');
    fs.writeFileSync(
      path.join(repo.work, 'src/SiteHeader.tsx'),
      'export const title = "Telemetry v2";\nexport const nav = ["Home", "Metrics", "Loop"];\n',
    );
    git(repo.work, 'commit', '-am', 'Bot PR 95');

    repo.syncBare({ 94: 'pr-94', 95: 'pr-95' });

    const { github, state } = createMockGitHub([
      {
        number: 94,
        title: 'feat: add telemetry SDK',
        user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
        created_at: '2026-12-12T04:42:24Z',
      },
      {
        number: 95,
        title: 'feat: add telemetry and UX loop',
        user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
        created_at: '2026-12-12T04:43:15Z',
      },
    ]);

    const res = await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      eventName: 'pull_request',
      triggerPrNumber: 95,
      gitDirOverride: repo.bare,
    });

    assert.deepEqual(res.supersededPrs, [94]);
    assert.equal(state.prs.get(94).state, 'closed');
    assert.ok(state.prs.get(94).labels.includes(LABEL_SUPERSEDED));
    assert.equal(state.prs.get(95).state, 'open');
    assert.equal(state.prs.get(95).draft, false);
    assert.deepEqual(res.pairwiseCollisionPrs, []);

    const auditComments = state.comments.get(94);
    assert.equal(auditComments.length, 1);
    assert.match(auditComments[0].body, new RegExp(SUPERSEDED_COMMENT_MARKER));
    assert.match(auditComments[0].body, /#95/);
    assert.match(auditComments[0].body, /src\/SiteHeader\.tsx/);
  } finally {
    repo.cleanup();
  }
});

test('supersedeAction=draft converts older duplicate bot PR to draft instead of closing', async () => {
  const repo = createTempRepo();
  try {
    git(repo.work, 'checkout', '-b', 'pr-101', 'main');
    fs.writeFileSync(path.join(repo.work, 'README.md'), '# Repo A\n');
    git(repo.work, 'commit', '-am', 'PR 101');

    git(repo.work, 'checkout', '-b', 'pr-102', 'main');
    fs.writeFileSync(path.join(repo.work, 'README.md'), '# Repo B\n');
    git(repo.work, 'commit', '-am', 'PR 102');

    repo.syncBare({ 101: 'pr-101', 102: 'pr-102' });

    const { github, state } = createMockGitHub([
      {
        number: 101,
        user: { login: 'app/google-labs-stitch', type: 'User' },
        created_at: '2026-12-12T01:00:00Z',
      },
      {
        number: 102,
        user: { login: 'app/google-labs-stitch', type: 'User' },
        created_at: '2026-12-12T02:00:00Z',
      },
    ]);

    const res = await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      supersedeAction: 'draft',
      eventName: 'push',
      gitDirOverride: repo.bare,
    });

    assert.deepEqual(res.supersededPrs, [101]);
    assert.equal(state.prs.get(101).state, 'open');
    assert.equal(state.prs.get(101).draft, true);
    assert.ok(state.prs.get(101).labels.includes(LABEL_SUPERSEDED));
    assert.equal(state.prs.get(102).draft, false);
  } finally {
    repo.cleanup();
  }
});

test('WIP caps convert excess unapproved bot PRs to draft with queue-capped label while exempting human and approved PRs', async () => {
  const repo = createTempRepo();
  try {
    // Create 4 disjoint PRs across different top-level dirs/files so none collide as duplicates
    const files = [
      ['pr-201', 'docs/a.md', 'doc a\n'],
      ['pr-202', 'scripts/b.mjs', 'export const b = 1;\n'],
      ['pr-203', 'design/c.svg', '<svg></svg>\n'],
      ['pr-204', 'tests/d.mjs', 'export const d = 1;\n'],
      ['pr-205', 'README.md', '# Human PR\n'],
    ];

    for (const [branch, relPath, content] of files) {
      git(repo.work, 'checkout', '-b', branch, 'main');
      const fullPath = path.join(repo.work, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content);
      git(repo.work, 'add', '.');
      git(repo.work, 'commit', '-m', branch);
    }

    repo.syncBare({ 201: 'pr-201', 202: 'pr-202', 203: 'pr-203', 204: 'pr-204', 205: 'pr-205' });

    const { github, state } = createMockGitHub([
      // Oldest unapproved bot PR -> should be queue-capped when maxOpenBotPrs = 2
      {
        number: 201,
        title: 'Bot docs',
        user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
        created_at: '2026-12-10T01:00:00Z',
      },
      // Human-approved bot PR -> exempt, never drafted
      {
        number: 202,
        title: 'Approved bot script',
        user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
        created_at: '2026-12-10T02:00:00Z',
        reviews: [{ user: { login: 'maintainer', type: 'User' }, state: 'APPROVED' }],
      },
      // Newer unapproved bot PR -> kept active (slot 2)
      {
        number: 203,
        title: 'Bot design',
        user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
        created_at: '2026-12-11T01:00:00Z',
      },
      // Newest unapproved bot PR -> kept active (slot 1)
      {
        number: 204,
        title: 'Bot tests',
        user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
        created_at: '2026-12-12T01:00:00Z',
      },
      // Human PR -> exempt, never drafted
      {
        number: 205,
        title: 'Human README update',
        user: { login: 'alice', type: 'User' },
        created_at: '2026-12-09T01:00:00Z',
      },
    ]);

    const res = await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      maxOpenBotPrs: 2,
      maxWorkstreamBotPrs: 1,
      eventName: 'push',
      gitDirOverride: repo.bare,
    });

    assert.deepEqual(res.queueCappedPrs, [201]);
    assert.equal(state.prs.get(201).draft, true);
    assert.ok(state.prs.get(201).labels.includes(LABEL_QUEUE_CAPPED));
    assert.equal(state.prs.get(202).draft, false);
    assert.equal(state.prs.get(203).draft, false);
    assert.equal(state.prs.get(204).draft, false);
    assert.equal(state.prs.get(205).draft, false);

    // Triage comment on capped PR includes queue-capped banner and deterministic review order
    const cappedComment = state.comments.get(201)[0].body;
    assert.match(cappedComment, /Queue capped/);
    assert.match(cappedComment, /Recommended review order/);
    // Human and approved PRs are prioritized ahead of capped draft PR #201
    const orderNumbers = res.reviewOrder.map((entry) => entry.number);
    assert.equal(orderNumbers[orderNumbers.length - 1], 201);
  } finally {
    repo.cleanup();
  }
});

test('human-authored, human-approved, and keep-open PRs are never closed or drafted even when colliding with newer bot PRs', async () => {
  const repo = createTempRepo();
  try {
    git(repo.work, 'checkout', '-b', 'pr-301', 'main');
    fs.writeFileSync(path.join(repo.work, 'server/app.mjs'), 'export const VERSION = "human";\n');
    git(repo.work, 'commit', '-am', 'Human PR');

    git(repo.work, 'checkout', '-b', 'pr-302', 'main');
    fs.writeFileSync(path.join(repo.work, 'server/app.mjs'), 'export const VERSION = "keep-open-bot";\n');
    git(repo.work, 'commit', '-am', 'Keep-open bot PR');

    git(repo.work, 'checkout', '-b', 'pr-303', 'main');
    fs.writeFileSync(path.join(repo.work, 'server/app.mjs'), 'export const VERSION = "newer-bot";\n');
    git(repo.work, 'commit', '-am', 'Newer bot PR');

    repo.syncBare({ 301: 'pr-301', 302: 'pr-302', 303: 'pr-303' });

    const { github, state } = createMockGitHub([
      {
        number: 301,
        user: { login: 'human-dev', type: 'User' },
        created_at: '2026-12-10T00:00:00Z',
      },
      {
        number: 302,
        user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
        labels: [LABEL_KEEP_OPEN],
        created_at: '2026-12-11T00:00:00Z',
      },
      {
        number: 303,
        user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
        created_at: '2026-12-12T00:00:00Z',
      },
    ]);

    const res = await runConflictTriage({
      github,
      remoteUrl: 'unused',
      baseBranch: 'main',
      maxOpenBotPrs: 1,
      eventName: 'push',
      gitDirOverride: repo.bare,
    });

    assert.deepEqual(res.supersededPrs, []);
    assert.deepEqual(res.queueCappedPrs, []);
    assert.equal(state.prs.get(301).state, 'open');
    assert.equal(state.prs.get(301).draft, false);
    assert.equal(state.prs.get(302).state, 'open');
    assert.equal(state.prs.get(302).draft, false);
    assert.equal(state.prs.get(303).state, 'open');
    assert.equal(state.prs.get(303).draft, false);
  } finally {
    repo.cleanup();
  }
});

test('runStaleBotPrSweep warns inactive unapproved bot PRs, closes after grace period, unstales active PRs, and skips exempt PRs', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const { github, state } = createMockGitHub([
    // #401: Inactive 6 days, not yet warned -> should be warned and labeled `stale`
    {
      number: 401,
      user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
      updated_at: '2026-12-09T10:00:00Z',
    },
    // #402: Inactive 8 days, warned 3 days ago -> should be closed with audit comment
    {
      number: 402,
      user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
      labels: [LABEL_STALE],
      updated_at: '2026-12-07T10:00:00Z',
      comments: [
        {
          id: 1,
          body: '<!-- conflict-triage-stale:v1 warnedAt=2026-12-12T10:00:00Z -->\nWarning',
        },
      ],
    },
    // #403: Recently updated (1 day ago) but has stale label -> should remove `stale` label
    {
      number: 403,
      user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
      labels: [LABEL_STALE],
      updated_at: '2026-12-14T12:00:00Z',
    },
    // #404: Human PR inactive 30 days -> exempt
    {
      number: 404,
      user: { login: 'human-author', type: 'User' },
      updated_at: '2026-11-15T12:00:00Z',
    },
    // #405: Human-approved bot PR inactive 30 days -> exempt
    {
      number: 405,
      user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
      updated_at: '2026-11-15T12:00:00Z',
      reviews: [{ user: { login: 'human-reviewer', type: 'User' }, state: 'APPROVED' }],
    },
    // #406: Bot PR with keep-open inactive 30 days -> exempt
    {
      number: 406,
      user: { login: 'google-labs-stitch[bot]', type: 'Bot' },
      labels: [LABEL_KEEP_OPEN],
      updated_at: '2026-11-15T12:00:00Z',
    },
  ]);

  const res = await runStaleBotPrSweep({
    github,
    baseBranch: 'main',
    staleDays: 5,
    staleGraceDays: 2,
    now,
  });

  assert.deepEqual(res.warnedPrs, [401]);
  assert.deepEqual(res.closedPrs, [402]);
  assert.deepEqual(res.unstaledPrs, [403]);
  assert.deepEqual(res.exemptPrs, [404, 405, 406]);

  assert.equal(state.prs.get(401).state, 'open');
  assert.ok(state.prs.get(401).labels.includes(LABEL_STALE));
  assert.equal(state.comments.get(401).length, 1);
  assert.match(state.comments.get(401)[0].body, /Stale Bot Pull Request Warning/);

  assert.equal(state.prs.get(402).state, 'closed');
  assert.match(state.comments.get(402)[1].body, /Stale Bot Pull Request Closed/);
  assert.match(state.comments.get(402)[1].body, /branch-cleanup\.yml/);

  assert.equal(state.prs.get(403).state, 'open');
  assert.ok(!state.prs.get(403).labels.includes(LABEL_STALE));

  assert.equal(state.prs.get(404).state, 'open');
  assert.equal(state.prs.get(405).state, 'open');
  assert.equal(state.prs.get(406).state, 'open');
});

test('buildReviewOrder ranks clean ready PRs deterministically ahead of colliding, conflicted, and draft PRs', () => {
  const openPrs = [
    { number: 10, title: 'Draft bot', draft: true },
    { number: 11, title: 'Direct conflict', draft: false },
    { number: 12, title: 'Pairwise collision', draft: false },
    { number: 13, title: 'Clean bot', draft: false },
    { number: 14, title: 'Clean human', draft: false },
  ];
  const simulation = new Map([
    [10, { directConflicts: [], pairwiseCollisions: [] }],
    [11, { directConflicts: ['a.js'], pairwiseCollisions: [] }],
    [12, { directConflicts: [], pairwiseCollisions: [{ prNumber: 99, files: ['b.js'] }] }],
    [13, { directConflicts: [], pairwiseCollisions: [] }],
    [14, { directConflicts: [], pairwiseCollisions: [] }],
  ]);
  const exemptions = new Map([
    [10, { exempt: false, reason: null }],
    [11, { exempt: false, reason: null }],
    [12, { exempt: false, reason: null }],
    [13, { exempt: false, reason: null }],
    [14, { exempt: true, reason: 'human-author' }],
  ]);

  const order = buildReviewOrder({ openPrs, simulation, exemptions });
  assert.deepEqual(
    order.map((e) => e.number),
    [14, 13, 12, 11, 10],
  );
  assert.equal(order[0].status, 'Clean');
  assert.equal(order[4].status, 'Draft');
});

test('validateConfig rejects out-of-range numeric thresholds and invalid enum inputs', () => {
  assert.throws(() => validateConfig({ maxOpenBotPrs: -1 }), /Invalid maxOpenBotPrs/);
  assert.throws(() => validateConfig({ duplicateOverlapThreshold: 1.5 }), /Invalid duplicateOverlapThreshold/);
  assert.throws(() => validateConfig({ supersedeAction: 'merge' }), /Invalid supersedeAction/);
  assert.throws(() => validateConfig({ staleDays: 0 }), /Invalid staleDays/);
  assert.throws(() => validateConfig({ mode: 'unknown' }), /Invalid mode/);

  const valid = validateConfig({
    maxOpenPrs: '40',
    maxOpenBotPrs: '3',
    maxWorkstreamBotPrs: '1',
    duplicateOverlapThreshold: '0.6',
    supersedeAction: 'draft',
    staleDays: '7',
    staleGraceDays: '3',
    mode: 'triage',
  });
  assert.equal(valid.maxOpenPrs, 40);
  assert.equal(valid.maxOpenBotPrs, 3);
  assert.equal(valid.duplicateOverlapThreshold, 0.6);
  assert.equal(valid.supersedeAction, 'draft');
});
