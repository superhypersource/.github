#!/usr/bin/env node
/**
 * Read-only automated conflict triage using `git merge-tree --write-tree`.
 *
 * Security & safety invariants:
 * - Never checks out untrusted pull request code into a working tree (uses a bare git dir).
 * - Never modifies repository refs or executes repository code.
 * - Never recommends or executes destructive history rewrites or unverified merge overrides.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const COMMENT_MARKER = '<!-- conflict-triage-bot:v1 -->';
export const LABEL_MERGE_CONFLICT = 'merge-conflict';
export const LABEL_PAIRWISE_COLLISION = 'pairwise-collision';
export const DEFAULT_MAX_OPEN_PRS = 150;

export const LABEL_DEFINITIONS = {
  [LABEL_MERGE_CONFLICT]: {
    name: LABEL_MERGE_CONFLICT,
    color: 'd73a4a',
    description: 'Pull request conflicts with origin/main (detected via git merge-tree)',
  },
  [LABEL_PAIRWISE_COLLISION]: {
    name: LABEL_PAIRWISE_COLLISION,
    color: 'fbca04',
    description: 'Pull request collides with one or more open sibling pull requests',
  },
};

/**
 * Run a git command safely without invoking a shell.
 */
function execGit(args, options = {}) {
  try {
    const stdout = execFileSync('git', args, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : String(err.message || ''),
    };
  }
}

/**
 * Parse stdout from `git merge-tree --write-tree --name-only --no-messages -z`.
 * Format: `<tree-oid>\0<file1>\0<file2>\0...`
 */
export function parseMergeTreeOutput(stdout) {
  if (!stdout) return { treeOid: '', conflictedFiles: [] };
  const parts = stdout.split('\0');
  const treeOid = (parts[0] || '').trim();
  const seen = new Set();
  for (let i = 1; i < parts.length; i += 1) {
    const entry = parts[i];
    if (entry && entry.length > 0) {
      seen.add(entry);
    }
  }
  return {
    treeOid,
    conflictedFiles: Array.from(seen).sort(),
  };
}

/**
 * Simulate a 3-way merge between two refs in a bare git directory without touching refs or worktree.
 */
export function runMergeTree(gitDir, refA, refB) {
  const res = execGit([
    '--git-dir',
    gitDir,
    'merge-tree',
    '--write-tree',
    '--name-only',
    '--no-messages',
    '-z',
    refA,
    refB,
  ]);

  if (res.status === 0) {
    const { treeOid } = parseMergeTreeOutput(res.stdout);
    return { clean: true, treeOid, conflictedFiles: [], error: null };
  }

  if (res.status === 1) {
    const { treeOid, conflictedFiles } = parseMergeTreeOutput(res.stdout);
    return { clean: false, treeOid, conflictedFiles, error: null };
  }

  return {
    clean: false,
    treeOid: '',
    conflictedFiles: [],
    error: (res.stderr || `git merge-tree exited with status ${res.status}`).trim(),
  };
}

/**
 * Return the sorted list of file paths modified by `headRef` relative to its merge-base with `baseRef`.
 */
export function getChangedFiles(gitDir, baseRef, headRef) {
  const mb = execGit(['--git-dir', gitDir, 'merge-base', baseRef, headRef]);
  if (mb.status !== 0) {
    return null;
  }
  const mergeBase = mb.stdout.trim();
  if (!mergeBase) return null;

  const diff = execGit([
    '--git-dir',
    gitDir,
    'diff',
    '--name-only',
    '-z',
    mergeBase,
    headRef,
  ]);
  if (diff.status !== 0) {
    return null;
  }

  const files = new Set();
  for (const part of diff.stdout.split('\0')) {
    if (part) files.add(part);
  }
  return files;
}

/**
 * Initialize a bare repository and fetch `baseBranch` plus open PR head refs in a single shallow fetch.
 * Automatically deepens/unshallows if any PR lacks a merge-base with `origin/<baseBranch>`.
 */
export function fetchBareTriageRepo({ remoteUrl, baseBranch, prNumbers, token, depth = 50 }) {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conflict-triage-'));
  const initRes = execGit(['init', '--bare', gitDir]);
  if (initRes.status !== 0) {
    throw new Error(`Failed to initialize bare repository: ${initRes.stderr}`);
  }

  const authArgs = [];
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    authArgs.push('-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`);
  }

  const refspecs = [
    `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
    ...prNumbers.map((num) => `+refs/pull/${num}/head:refs/triage/pr-${num}`),
  ];

  const fetchArgs = [
    ...authArgs,
    '--git-dir',
    gitDir,
    'fetch',
    '--no-tags',
    '--quiet',
    `--depth=${depth}`,
    remoteUrl,
    ...refspecs,
  ];
  const fetchRes = execGit(fetchArgs);
  if (fetchRes.status !== 0) {
    throw new Error(`git fetch failed (status ${fetchRes.status}): ${fetchRes.stderr}`);
  }

  const baseRef = `refs/remotes/origin/${baseBranch}`;
  let needsFullHistory = false;
  for (const num of prNumbers) {
    const mb = execGit(['--git-dir', gitDir, 'merge-base', baseRef, `refs/triage/pr-${num}`]);
    if (mb.status !== 0) {
      needsFullHistory = true;
      break;
    }
  }

  if (needsFullHistory) {
    const unshallowRes = execGit([
      ...authArgs,
      '--git-dir',
      gitDir,
      'fetch',
      '--no-tags',
      '--quiet',
      '--unshallow',
      remoteUrl,
      ...refspecs,
    ]);
    if (unshallowRes.status !== 0) {
      // Fallback: full fetch without --unshallow in case remote was not shallow
      execGit([
        ...authArgs,
        '--git-dir',
        gitDir,
        'fetch',
        '--no-tags',
        '--quiet',
        remoteUrl,
        ...refspecs,
      ]);
    }
  }

  return gitDir;
}

/**
 * Evaluate direct conflicts against `baseRef` and pairwise collisions across open PRs.
 *
 * @param {object} params
 * @param {string} params.gitDir - Path to bare git repository
 * @param {string} params.baseRef - Base ref (e.g. 'refs/remotes/origin/main')
 * @param {Array<{number: number, ref: string, title?: string}>} params.prs
 * @returns {Map<number, {
 *   number: number,
 *   directConflicts: string[],
 *   directError: string | null,
 *   pairwiseCollisions: Array<{prNumber: number, files: string[]}>
 * }>}
 */
export function simulateRepositoryConflicts({ gitDir, baseRef, prs }) {
  const results = new Map();
  const changedFilesByPr = new Map();

  for (const pr of prs) {
    const direct = runMergeTree(gitDir, baseRef, pr.ref);
    results.set(pr.number, {
      number: pr.number,
      directConflicts: direct.conflictedFiles,
      directError: direct.error,
      pairwiseCollisions: [],
    });
    changedFilesByPr.set(pr.number, getChangedFiles(gitDir, baseRef, pr.ref));
  }

  for (let i = 0; i < prs.length; i += 1) {
    for (let j = i + 1; j < prs.length; j += 1) {
      const prA = prs[i];
      const prB = prs[j];
      const filesA = changedFilesByPr.get(prA.number);
      const filesB = changedFilesByPr.get(prB.number);

      // Compute shared changed files between PR A and PR B.
      // Only PRs touching at least one common file can have a true pairwise collision.
      let sharedFiles = null;
      if (filesA && filesB) {
        sharedFiles = new Set();
        for (const f of filesA) {
          if (filesB.has(f)) sharedFiles.add(f);
        }
        if (sharedFiles.size === 0) {
          continue;
        }
      }

      const pair = runMergeTree(gitDir, prA.ref, prB.ref);
      if (pair.clean || pair.error) {
        continue;
      }

      const collidingFiles = sharedFiles
        ? pair.conflictedFiles.filter((f) => sharedFiles.has(f))
        : pair.conflictedFiles;

      if (collidingFiles.length > 0) {
        results.get(prA.number).pairwiseCollisions.push({
          prNumber: prB.number,
          files: collidingFiles,
        });
        results.get(prB.number).pairwiseCollisions.push({
          prNumber: prA.number,
          files: collidingFiles,
        });
      }
    }
  }

  for (const entry of results.values()) {
    entry.pairwiseCollisions.sort((a, b) => a.prNumber - b.prNumber);
  }

  return results;
}

/**
 * Render the single idempotent sticky comment body for a pull request.
 */
export function renderTriageComment({
  baseBranch = 'main',
  testCommand = 'npm test',
  directConflicts = [],
  pairwiseCollisions = [],
}) {
  const hasDirect = directConflicts.length > 0;
  const hasPairwise = pairwiseCollisions.length > 0;

  const lines = [COMMENT_MARKER, '### Automated Conflict Triage', ''];

  if (!hasDirect && !hasPairwise) {
    lines.push(
      `✅ **No conflicts detected** against \`origin/${baseBranch}\` and **0 pairwise collisions** with open sibling pull requests.`,
      '',
      'This pull request is clean and ready for review / GitHub Merge Queue once required checks pass.',
    );
    return lines.join('\n');
  }

  if (hasDirect) {
    lines.push(
      `⚠️ **Direct merge conflict with \`origin/${baseBranch}\`** (\`${directConflicts.length}\` conflicting file${directConflicts.length === 1 ? '' : 's'}):`,
      '',
      ...directConflicts.map((file) => `- \`${file}\``),
      '',
      '#### Safe non-destructive resolution steps',
      '',
      '```bash',
      'git fetch origin',
      `git merge origin/${baseBranch}`,
      '# Resolve the conflicts in the files listed above, then stage and commit:',
      'git add <resolved-files>',
      'git commit',
      testCommand,
      'git push',
      '```',
      '',
      '> **Note:** Use a standard merge commit and normal `git push`. Do not rewrite branch history or bypass required checks.',
      '',
    );
  } else {
    lines.push(`✅ **Clean against \`origin/${baseBranch}\`** (0 direct conflicts).`, '');
  }

  if (hasPairwise) {
    lines.push(
      `🔀 **Pairwise collisions with open sibling pull requests** (\`${pairwiseCollisions.length}\` colliding PR${pairwiseCollisions.length === 1 ? '' : 's'}):`,
      '',
    );
    for (const collision of pairwiseCollisions) {
      const fileList = collision.files.map((f) => `\`${f}\``).join(', ');
      lines.push(`- **#${collision.prNumber}**: ${fileList}`);
    }
    lines.push(
      '',
      'Coordinate merge order with the authors of the sibling pull requests above. Once one merges into `' +
        baseBranch +
        '`, update the remaining branch using `git fetch origin && git merge origin/' +
        baseBranch +
        '` and re-queue in GitHub Merge Queue.',
    );
  }

  return lines.join('\n').trimEnd();
}

/**
 * Create a lightweight GitHub REST API client using Node's built-in fetch.
 */
export function createGitHubClient({ owner, repo, token, apiBase = 'https://api.github.com' }) {
  async function request(method, apiPath, body) {
    const url = `${apiBase}${apiPath}`;
    const res = await fetch(url, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'superhypersource-conflict-triage',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (res.status === 204) return null;
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const err = new Error(`GitHub API ${method} ${apiPath} failed (${res.status}): ${text}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  return {
    async listOpenPullRequests(baseBranch, maxOpenPrs = DEFAULT_MAX_OPEN_PRS) {
      const prs = [];
      let page = 1;
      while (prs.length < maxOpenPrs) {
        const perPage = Math.min(100, maxOpenPrs - prs.length);
        const batch = await request(
          'GET',
          `/repos/${owner}/${repo}/pulls?state=open&base=${encodeURIComponent(baseBranch)}&sort=updated&direction=desc&per_page=${perPage}&page=${page}`,
        );
        if (!Array.isArray(batch) || batch.length === 0) break;
        prs.push(...batch);
        if (batch.length < perPage) break;
        page += 1;
      }
      return prs.slice(0, maxOpenPrs);
    },

    async ensureLabel(labelDef) {
      try {
        await request('POST', `/repos/${owner}/${repo}/labels`, labelDef);
      } catch (err) {
        // 422 means the label already exists; 403 may occur on fork PRs with read-only token
        if (err.status !== 422 && err.status !== 403) {
          throw err;
        }
      }
    },

    async addLabels(prNumber, labels) {
      if (labels.length === 0) return;
      try {
        await request('POST', `/repos/${owner}/${repo}/issues/${prNumber}/labels`, { labels });
      } catch (err) {
        if (err.status !== 422) throw err;
      }
    },

    async removeLabel(prNumber, labelName) {
      try {
        await request(
          'DELETE',
          `/repos/${owner}/${repo}/issues/${prNumber}/labels/${encodeURIComponent(labelName)}`,
        );
      } catch (err) {
        if (err.status !== 404) throw err;
      }
    },

    async listComments(prNumber) {
      const comments = [];
      let page = 1;
      while (true) {
        const batch = await request(
          'GET',
          `/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
        );
        if (!Array.isArray(batch) || batch.length === 0) break;
        comments.push(...batch);
        if (batch.length < 100) break;
        page += 1;
      }
      return comments;
    },

    async createComment(prNumber, body) {
      return request('POST', `/repos/${owner}/${repo}/issues/${prNumber}/comments`, { body });
    },

    async updateComment(commentId, body) {
      return request('PATCH', `/repos/${owner}/${repo}/issues/comments/${commentId}`, { body });
    },
  };
}

/**
 * Apply or remove labels and create/update the sticky triage comment for a single PR.
 */
export async function syncPullRequestTriage({
  github,
  pr,
  triageResult,
  baseBranch = 'main',
  testCommand = 'npm test',
}) {
  const existingLabels = new Set((pr.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));
  const hasDirect = triageResult.directConflicts.length > 0;
  const hasPairwise = triageResult.pairwiseCollisions.length > 0;

  const labelsToAdd = [];
  if (hasDirect && !existingLabels.has(LABEL_MERGE_CONFLICT)) {
    labelsToAdd.push(LABEL_MERGE_CONFLICT);
  }
  if (hasPairwise && !existingLabels.has(LABEL_PAIRWISE_COLLISION)) {
    labelsToAdd.push(LABEL_PAIRWISE_COLLISION);
  }

  try {
    if (labelsToAdd.length > 0) {
      await github.addLabels(pr.number, labelsToAdd);
    }
    if (!hasDirect && existingLabels.has(LABEL_MERGE_CONFLICT)) {
      await github.removeLabel(pr.number, LABEL_MERGE_CONFLICT);
    }
    if (!hasPairwise && existingLabels.has(LABEL_PAIRWISE_COLLISION)) {
      await github.removeLabel(pr.number, LABEL_PAIRWISE_COLLISION);
    }

    const comments = await github.listComments(pr.number);
    const existingComment = comments.find(
      (c) => typeof c.body === 'string' && c.body.includes(COMMENT_MARKER),
    );

    if (hasDirect || hasPairwise || existingComment) {
      const nextBody = renderTriageComment({
        baseBranch,
        testCommand,
        directConflicts: triageResult.directConflicts,
        pairwiseCollisions: triageResult.pairwiseCollisions,
      });

      if (existingComment) {
        if (existingComment.body.trim() !== nextBody.trim()) {
          await github.updateComment(existingComment.id, nextBody);
        }
      } else {
        await github.createComment(pr.number, nextBody);
      }
    }
  } catch (err) {
    if (err.status === 403) {
      console.warn(
        `[conflict-triage] Skipping write updates for PR #${pr.number} due to insufficient token permissions (403, e.g. fork PR).`,
      );
      return;
    }
    throw err;
  }
}

/**
 * End-to-end conflict triage runner.
 */
export async function runConflictTriage({
  github,
  remoteUrl,
  baseBranch = 'main',
  testCommand = 'npm test',
  maxOpenPrs = DEFAULT_MAX_OPEN_PRS,
  eventName = 'push',
  triggerPrNumber = null,
  token = '',
  gitDirOverride = null,
}) {
  const openPrs = await github.listOpenPullRequests(baseBranch, maxOpenPrs);
  if (openPrs.length === 0) {
    console.log(`[conflict-triage] No open pull requests targeting ${baseBranch}.`);
    return { evaluated: 0, directConflictPrs: [], pairwiseCollisionPrs: [], truncated: false };
  }

  const truncated = openPrs.length >= maxOpenPrs;
  if (truncated) {
    console.warn(
      `[conflict-triage] Reached max-open-prs limit (${maxOpenPrs}) for ${baseBranch}; older open pull requests may have been truncated.`,
    );
  }

  await github.ensureLabel(LABEL_DEFINITIONS[LABEL_MERGE_CONFLICT]);
  await github.ensureLabel(LABEL_DEFINITIONS[LABEL_PAIRWISE_COLLISION]);

  const prNumbers = openPrs.map((pr) => pr.number);
  const ownedGitDir = !gitDirOverride;
  const gitDir =
    gitDirOverride ||
    fetchBareTriageRepo({
      remoteUrl,
      baseBranch,
      prNumbers,
      token,
    });

  try {
    const baseRef = `refs/remotes/origin/${baseBranch}`;
    const prRefs = openPrs.map((pr) => ({
      number: pr.number,
      ref: pr.ref || `refs/triage/pr-${pr.number}`,
      title: pr.title,
    }));

    const simulation = simulateRepositoryConflicts({
      gitDir,
      baseRef,
      prs: prRefs,
    });

    // Determine which PRs need label/comment synchronization:
    // - On `push` / `schedule` / `workflow_dispatch`: sync all open PRs.
    // - On `pull_request`: sync the triggering PR plus any open PR that has detected
    //   direct conflicts, detected pairwise collisions, or an existing triage label
    //   (`merge-conflict` or `pairwise-collision`) so drifted or previously evicted PRs
    //   reconcile while clean, unlabeled siblings avoid unnecessary listComments API calls.
    const targetPrNumbers = new Set();
    if (eventName === 'pull_request' && triggerPrNumber) {
      targetPrNumbers.add(triggerPrNumber);
      for (const pr of openPrs) {
        const result = simulation.get(pr.number);
        const hasDetectedConflict =
          Boolean(result) &&
          (result.directConflicts.length > 0 || result.pairwiseCollisions.length > 0);
        const labels = (pr.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
        const hasTriageLabel =
          labels.includes(LABEL_MERGE_CONFLICT) || labels.includes(LABEL_PAIRWISE_COLLISION);
        if (hasDetectedConflict || hasTriageLabel) {
          targetPrNumbers.add(pr.number);
        }
      }
    } else {
      for (const pr of openPrs) {
        targetPrNumbers.add(pr.number);
      }
    }

    const directConflictPrs = [];
    const pairwiseCollisionPrs = [];

    for (const pr of openPrs) {
      const result = simulation.get(pr.number);
      if (!result) continue;
      if (result.directConflicts.length > 0) directConflictPrs.push(pr.number);
      if (result.pairwiseCollisions.length > 0) pairwiseCollisionPrs.push(pr.number);

      if (targetPrNumbers.has(pr.number)) {
        await syncPullRequestTriage({
          github,
          pr,
          triageResult: result,
          baseBranch,
          testCommand,
        });
      }
    }

    console.log(
      `[conflict-triage] Evaluated ${openPrs.length} open PR(s): ` +
        `${directConflictPrs.length} direct conflict(s) [${directConflictPrs.join(', ')}], ` +
        `${pairwiseCollisionPrs.length} pairwise collision(s) [${pairwiseCollisionPrs.join(', ')}].`,
    );

    return {
      evaluated: openPrs.length,
      directConflictPrs,
      pairwiseCollisionPrs,
      simulation,
      truncated,
    };
  } finally {
    if (ownedGitDir) {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  }
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!token || !repository || !repository.includes('/')) {
    console.error('GITHUB_TOKEN and GITHUB_REPOSITORY (owner/repo) are required.');
    process.exit(1);
  }

  const [owner, repo] = repository.split('/');
  const baseBranch = process.env.BASE_BRANCH || 'main';
  const testCommand = process.env.TEST_COMMAND || 'npm test';
  const maxOpenPrs =
    Number.parseInt(process.env.MAX_OPEN_PRS || String(DEFAULT_MAX_OPEN_PRS), 10) ||
    DEFAULT_MAX_OPEN_PRS;
  const eventName = process.env.GITHUB_EVENT_NAME || 'push';
  const triggerPrNumber = process.env.PR_NUMBER ? Number.parseInt(process.env.PR_NUMBER, 10) : null;

  const github = createGitHubClient({ owner, repo, token });
  const remoteUrl = `https://github.com/${owner}/${repo}.git`;

  await runConflictTriage({
    github,
    remoteUrl,
    baseBranch,
    testCommand,
    maxOpenPrs,
    eventName,
    triggerPrNumber,
    token,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[conflict-triage] Fatal error:', err);
    process.exit(1);
  });
}
