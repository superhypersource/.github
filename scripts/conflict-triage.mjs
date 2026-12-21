#!/usr/bin/env node
/**
 * Read-only automated conflict triage and active PR queue governance using `git merge-tree --write-tree`.
 *
 * Security & safety invariants:
 * - Never checks out untrusted pull request code into a working tree (uses a bare git dir).
 * - Never modifies repository refs or executes repository code.
 * - Never recommends or executes destructive history rewrites, force pushes, auto-merges, or auto-deploys.
 * - Never closes or converts to draft human-authored PRs, human-approved PRs, or PRs labeled `keep-open`.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const COMMENT_MARKER = '<!-- conflict-triage-bot:v1 -->';
export const SUPERSEDED_COMMENT_MARKER = '<!-- conflict-triage-superseded:v1 -->';
export const STALE_COMMENT_MARKER = '<!-- conflict-triage-stale:v1 -->';

export const LABEL_MERGE_CONFLICT = 'merge-conflict';
export const LABEL_PAIRWISE_COLLISION = 'pairwise-collision';
export const LABEL_QUEUE_CAPPED = 'queue-capped';
export const LABEL_SUPERSEDED = 'superseded';
export const LABEL_STALE = 'stale';
export const LABEL_KEEP_OPEN = 'keep-open';

export const DEFAULT_BOT_AUTHORS = [
  'app/google-labs-stitch',
  'google-labs-stitch[bot]',
  'google-labs-stitch',
  'app/google-labs-jules',
  'google-labs-jules[bot]',
  'google-labs-jules',
  'dependabot[bot]',
  'renovate[bot]',
  'github-actions[bot]',
];

export const VALID_SUPERSEDE_ACTIONS = new Set(['close', 'draft']);
export const VALID_TRIAGE_MODES = new Set(['triage', 'stale-sweep']);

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
  [LABEL_QUEUE_CAPPED]: {
    name: LABEL_QUEUE_CAPPED,
    color: 'd93f0b',
    description: 'Bot pull request converted to draft because repository or workstream WIP cap was exceeded',
  },
  [LABEL_SUPERSEDED]: {
    name: LABEL_SUPERSEDED,
    color: '6e7781',
    description: 'Bot pull request superseded by a newer overlapping pull request',
  },
  [LABEL_STALE]: {
    name: LABEL_STALE,
    color: 'ededed',
    description: 'Unreviewed bot pull request marked stale due to inactivity',
  },
};

/**
 * Parse and validate numeric/enum governance configuration values.
 */
export function validateConfig({
  maxOpenPrs = 50,
  maxOpenBotPrs = 5,
  maxWorkstreamBotPrs = 1,
  duplicateOverlapThreshold = 0.5,
  supersedeAction = 'close',
  staleDays = 5,
  staleGraceDays = 2,
  mode = 'triage',
} = {}) {
  const parseIntRange = (name, value, min, max) => {
    const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new Error(`Invalid ${name}: expected integer in [${min}, ${max}], got ${JSON.stringify(value)}`);
    }
    return n;
  };

  const parseFloatRange = (name, value, min, max) => {
    const n = typeof value === 'number' ? value : Number.parseFloat(String(value));
    if (!Number.isFinite(n) || n < min || n > max) {
      throw new Error(`Invalid ${name}: expected number in [${min}, ${max}], got ${JSON.stringify(value)}`);
    }
    return n;
  };

  if (!VALID_SUPERSEDE_ACTIONS.has(supersedeAction)) {
    throw new Error(
      `Invalid supersedeAction: expected one of ${Array.from(VALID_SUPERSEDE_ACTIONS).join(', ')}, got ${JSON.stringify(supersedeAction)}`,
    );
  }
  if (!VALID_TRIAGE_MODES.has(mode)) {
    throw new Error(
      `Invalid mode: expected one of ${Array.from(VALID_TRIAGE_MODES).join(', ')}, got ${JSON.stringify(mode)}`,
    );
  }

  return {
    maxOpenPrs: parseIntRange('maxOpenPrs', maxOpenPrs, 1, 500),
    maxOpenBotPrs: parseIntRange('maxOpenBotPrs', maxOpenBotPrs, 0, 500),
    maxWorkstreamBotPrs: parseIntRange('maxWorkstreamBotPrs', maxWorkstreamBotPrs, 0, 500),
    duplicateOverlapThreshold: parseFloatRange('duplicateOverlapThreshold', duplicateOverlapThreshold, 0.01, 1.0),
    supersedeAction,
    staleDays: parseIntRange('staleDays', staleDays, 1, 365),
    staleGraceDays: parseIntRange('staleGraceDays', staleGraceDays, 1, 90),
    mode,
  };
}

/**
 * Normalize a comma-separated bot authors list or array into a lowercase Set.
 */
export function parseBotAuthors(botAuthors = DEFAULT_BOT_AUTHORS) {
  const entries = Array.isArray(botAuthors)
    ? botAuthors
    : String(botAuthors || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  const normalized = new Set();
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    normalized.add(lower);
    if (lower.startsWith('app/')) {
      const bare = lower.slice(4);
      normalized.add(bare);
      normalized.add(`${bare}[bot]`);
    } else if (lower.endsWith('[bot]')) {
      const bare = lower.slice(0, -5);
      normalized.add(bare);
      normalized.add(`app/${bare}`);
    }
  }
  return normalized;
}

/**
 * Determine whether a user object represents a bot account.
 */
export function isBotUser(user, botAuthors = DEFAULT_BOT_AUTHORS) {
  if (!user || typeof user !== 'object') return false;
  if (typeof user.type === 'string' && user.type.toLowerCase() === 'bot') {
    return true;
  }
  const login = typeof user.login === 'string' ? user.login.trim().toLowerCase() : '';
  if (!login) return false;
  if (login.endsWith('[bot]')) return true;
  const knownBots = botAuthors instanceof Set ? botAuthors : parseBotAuthors(botAuthors);
  return knownBots.has(login);
}

/**
 * Determine whether a PR was opened by an autonomous bot author.
 */
export function isBotPullRequest(pr, botAuthors = DEFAULT_BOT_AUTHORS) {
  return isBotUser(pr?.user, botAuthors);
}

/**
 * Extract label names from a PR object.
 */
function getLabelNames(pr) {
  return (pr?.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean);
}

/**
 * Check whether a PR carries the `keep-open` override label.
 */
export function hasKeepOpenLabel(pr) {
  return getLabelNames(pr).some((name) => name.toLowerCase() === LABEL_KEEP_OPEN);
}

/**
 * Determine whether a PR has at least one active human approval review.
 * Tracks the latest decisive review state (APPROVED, CHANGES_REQUESTED, DISMISSED) per human reviewer.
 */
export function hasHumanApproval(reviews = [], botAuthors = DEFAULT_BOT_AUTHORS) {
  const latestByHuman = new Map();
  for (const review of reviews) {
    if (!review || !review.user || isBotUser(review.user, botAuthors)) {
      continue;
    }
    const login = (review.user.login || '').toLowerCase();
    if (!login) continue;
    const state = (review.state || '').toUpperCase();
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED' || state === 'DISMISSED') {
      latestByHuman.set(login, state);
    }
  }
  for (const state of latestByHuman.values()) {
    if (state === 'APPROVED') return true;
  }
  return false;
}

/**
 * Determine whether a PR is exempt from automated draft/close governance actions.
 */
export function isExemptFromAutomation(pr, { reviews = [], botAuthors = DEFAULT_BOT_AUTHORS } = {}) {
  if (!isBotPullRequest(pr, botAuthors)) {
    return { exempt: true, reason: 'human-author' };
  }
  if (hasKeepOpenLabel(pr)) {
    return { exempt: true, reason: 'keep-open' };
  }
  if (hasHumanApproval(reviews, botAuthors)) {
    return { exempt: true, reason: 'human-approved' };
  }
  return { exempt: false, reason: null };
}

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
 * Return the set of file paths modified by `headRef` relative to its merge-base with `baseRef`.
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
 * Compute changed-file overlap metrics between two file sets.
 */
export function computeFileOverlap(filesA, filesB) {
  if (!filesA || !filesB || filesA.size === 0 || filesB.size === 0) {
    return { sharedFiles: [], overlapRatio: 0, jaccardRatio: 0 };
  }
  const shared = [];
  for (const f of filesA) {
    if (filesB.has(f)) shared.push(f);
  }
  shared.sort();
  const minSize = Math.min(filesA.size, filesB.size);
  const unionSize = filesA.size + filesB.size - shared.length;
  return {
    sharedFiles: shared,
    overlapRatio: minSize > 0 ? shared.length / minSize : 0,
    jaccardRatio: unionSize > 0 ? shared.length / unionSize : 0,
  };
}

/**
 * Infer a deterministic workstream key for per-workstream WIP capping.
 */
export function inferWorkstream(pr, changedFiles = []) {
  const labels = getLabelNames(pr);
  for (const label of labels) {
    const lower = label.toLowerCase();
    if (lower.startsWith('workstream:') || lower.startsWith('area:')) {
      return lower;
    }
  }

  const files = Array.isArray(changedFiles) ? changedFiles : Array.from(changedFiles || []);
  if (files.length > 0) {
    const counts = new Map();
    for (const file of files) {
      const parts = file.split('/').filter(Boolean);
      let key = 'root';
      if (parts.length >= 2) {
        key =
          parts[0] === 'src' || parts[0] === 'packages' || parts[0] === '.github'
            ? `${parts[0]}/${parts[1]}`
            : parts[0];
      }
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return `path:${sorted[0][0]}`;
  }

  return 'general';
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
 *   pairwiseCollisions: Array<{prNumber: number, files: string[]}>,
 *   changedFiles: string[]
 * }>}
 */
export function simulateRepositoryConflicts({ gitDir, baseRef, prs }) {
  const results = new Map();
  const changedFilesByPr = new Map();

  for (const pr of prs) {
    const direct = runMergeTree(gitDir, baseRef, pr.ref);
    const changedSet = getChangedFiles(gitDir, baseRef, pr.ref);
    changedFilesByPr.set(pr.number, changedSet);
    results.set(pr.number, {
      number: pr.number,
      directConflicts: direct.conflictedFiles,
      directError: direct.error,
      pairwiseCollisions: [],
      changedFiles: changedSet ? Array.from(changedSet).sort() : [],
    });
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
 * Compare two PRs by recency (newest first). Falls back to PR number descending.
 */
function compareNewestFirst(a, b) {
  const timeA = a.created_at ? Date.parse(a.created_at) : 0;
  const timeB = b.created_at ? Date.parse(b.created_at) : 0;
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeB - timeA;
  }
  return b.number - a.number;
}

/**
 * Plan duplicate bot PR superseding based on changed-file overlap and pairwise collision data.
 * Only non-exempt bot PRs can be superseded. Newer valid bot PRs supersede older colliding/overlapping ones.
 */
export function planDuplicateSuperseding({
  openPrs,
  simulation,
  exemptions,
  duplicateOverlapThreshold = 0.5,
}) {
  const candidates = openPrs
    .filter((pr) => {
      const ex = exemptions.get(pr.number);
      return ex && !ex.exempt;
    })
    .sort((a, b) => {
      // Prefer ready-for-review over draft as the surviving replacement, then newest first.
      const draftDiff = Number(Boolean(a.draft)) - Number(Boolean(b.draft));
      if (draftDiff !== 0) return draftDiff;
      return compareNewestFirst(a, b);
    });

  const superseded = new Map();
  const highOverlapThreshold = Math.max(duplicateOverlapThreshold, 0.8);

  for (let i = 0; i < candidates.length; i += 1) {
    const newer = candidates[i];
    if (superseded.has(newer.number)) continue;

    const newerSim = simulation.get(newer.number);
    const newerFiles = new Set(newerSim?.changedFiles || []);
    const newerCollisions = new Map(
      (newerSim?.pairwiseCollisions || []).map((c) => [c.prNumber, c.files]),
    );

    for (let j = i + 1; j < candidates.length; j += 1) {
      const older = candidates[j];
      if (superseded.has(older.number)) continue;

      const olderSim = simulation.get(older.number);
      const olderFiles = new Set(olderSim?.changedFiles || []);
      const { sharedFiles, overlapRatio } = computeFileOverlap(newerFiles, olderFiles);
      const collidingFiles = newerCollisions.get(older.number) || [];
      const hasCollision = collidingFiles.length > 0;

      const isDuplicate =
        (hasCollision && overlapRatio >= duplicateOverlapThreshold) ||
        overlapRatio >= highOverlapThreshold;

      if (isDuplicate) {
        superseded.set(older.number, {
          supersededPrNumber: older.number,
          replacementPrNumber: newer.number,
          overlapRatio,
          sharedFiles,
          collidingFiles,
        });
      }
    }
  }

  return superseded;
}

/**
 * Plan per-workstream and per-repository open bot PR caps.
 * Selects overflow non-exempt, non-draft, non-superseded bot PRs to convert to draft and label `queue-capped`.
 */
export function planQueueCaps({
  openPrs,
  simulation,
  exemptions,
  supersededNumbers = new Set(),
  maxOpenBotPrs = 5,
  maxWorkstreamBotPrs = 1,
}) {
  const activeBotPrs = openPrs.filter((pr) => {
    if (supersededNumbers.has(pr.number)) return false;
    if (pr.draft) return false;
    const ex = exemptions.get(pr.number);
    return ex && !ex.exempt;
  });

  // Rank candidates to keep active: cleanest first (0 direct conflicts, fewest pairwise collisions), then newest first.
  const ranked = [...activeBotPrs].sort((a, b) => {
    const simA = simulation.get(a.number);
    const simB = simulation.get(b.number);
    const directA = simA?.directConflicts.length || 0;
    const directB = simB?.directConflicts.length || 0;
    if ((directA === 0) !== (directB === 0)) return directA === 0 ? -1 : 1;
    if (directA !== directB) return directA - directB;

    const pairA = (simA?.pairwiseCollisions || []).filter((c) => !supersededNumbers.has(c.prNumber)).length;
    const pairB = (simB?.pairwiseCollisions || []).filter((c) => !supersededNumbers.has(c.prNumber)).length;
    if (pairA !== pairB) return pairA - pairB;

    return compareNewestFirst(a, b);
  });

  const capped = new Map();
  const workstreamCounts = new Map();
  let keptTotal = 0;

  for (const pr of ranked) {
    const sim = simulation.get(pr.number);
    const workstream = inferWorkstream(pr, sim?.changedFiles || []);
    const wsCount = workstreamCounts.get(workstream) || 0;

    if (wsCount >= maxWorkstreamBotPrs) {
      capped.set(pr.number, {
        prNumber: pr.number,
        reason: 'workstream-cap',
        workstream,
        cap: maxWorkstreamBotPrs,
      });
      continue;
    }

    if (keptTotal >= maxOpenBotPrs) {
      capped.set(pr.number, {
        prNumber: pr.number,
        reason: 'repo-cap',
        workstream,
        cap: maxOpenBotPrs,
      });
      continue;
    }

    workstreamCounts.set(workstream, wsCount + 1);
    keptTotal += 1;
  }

  return capped;
}

/**
 * Build a deterministic recommended review order for active open PRs.
 */
export function buildReviewOrder({
  openPrs,
  simulation,
  exemptions = new Map(),
  closedNumbers = new Set(),
  cappedNumbers = new Set(),
  limit = 10,
}) {
  const entries = [];
  for (const pr of openPrs) {
    if (closedNumbers.has(pr.number)) continue;
    const sim = simulation.get(pr.number) || { directConflicts: [], pairwiseCollisions: [] };
    const activeCollisions = (sim.pairwiseCollisions || []).filter(
      (c) => !closedNumbers.has(c.prNumber),
    );
    const isDraft = Boolean(pr.draft) || cappedNumbers.has(pr.number);
    const ex = exemptions.get(pr.number);
    const isPriorityHuman = Boolean(ex && (ex.reason === 'human-author' || ex.reason === 'human-approved'));

    let status = 'Clean';
    if (isDraft && cappedNumbers.has(pr.number)) {
      status = 'Draft (queue-capped)';
    } else if (isDraft) {
      status = 'Draft';
    } else if (sim.directConflicts.length > 0) {
      status = `Direct conflict (${sim.directConflicts.length})`;
    } else if (activeCollisions.length > 0) {
      status = `Pairwise collision (${activeCollisions.length})`;
    }

    entries.push({
      number: pr.number,
      title: pr.title || `PR #${pr.number}`,
      isDraft,
      directCount: sim.directConflicts.length,
      pairwiseCount: activeCollisions.length,
      isPriorityHuman,
      status,
    });
  }

  entries.sort((a, b) => {
    if (a.isDraft !== b.isDraft) return a.isDraft ? 1 : -1;
    if ((a.directCount === 0) !== (b.directCount === 0)) return a.directCount === 0 ? -1 : 1;
    if (a.pairwiseCount !== b.pairwiseCount) return a.pairwiseCount - b.pairwiseCount;
    if (a.isPriorityHuman !== b.isPriorityHuman) return a.isPriorityHuman ? -1 : 1;
    return a.number - b.number;
  });

  return entries.slice(0, limit);
}

/**
 * Render the single idempotent sticky comment body for a pull request.
 */
export function renderTriageComment({
  baseBranch = 'main',
  testCommand = 'npm test',
  directConflicts = [],
  pairwiseCollisions = [],
  queueCapInfo = null,
  reviewOrder = [],
}) {
  const hasDirect = directConflicts.length > 0;
  const hasPairwise = pairwiseCollisions.length > 0;

  const lines = [COMMENT_MARKER, '### Automated Conflict Triage', ''];

  if (queueCapInfo) {
    const scopeText =
      queueCapInfo.reason === 'workstream-cap'
        ? `per-workstream cap (\`${queueCapInfo.workstream}\`, max \`${queueCapInfo.cap}\`)`
        : `repository bot WIP cap (max \`${queueCapInfo.cap}\`)`;
    lines.push(
      `⏸️ **Queue capped**: Converted to draft and labeled \`${LABEL_QUEUE_CAPPED}\` because this repository exceeded its ${scopeText}. Add the \`${LABEL_KEEP_OPEN}\` label or submit a human approval review to exempt this PR.`,
      '',
    );
  }

  if (!hasDirect && !hasPairwise) {
    lines.push(
      `✅ **No conflicts detected** against \`origin/${baseBranch}\` and **0 pairwise collisions** with open sibling pull requests.`,
      '',
      'This pull request is clean and ready for review / GitHub Merge Queue once required checks pass.',
    );
  } else {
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
  }

  if (reviewOrder.length > 0) {
    lines.push(
      '',
      '#### Recommended review order',
      '',
      '| Rank | PR | Status |',
      '| --- | --- | --- |',
    );
    reviewOrder.forEach((item, index) => {
      lines.push(`| ${index + 1} | #${item.number} | ${item.status} |`);
    });
  }

  return lines.join('\n').trimEnd();
}

/**
 * Render structured audit comment for a superseded duplicate bot PR.
 */
export function renderSupersededComment({
  replacementPrNumber,
  overlapRatio,
  sharedFiles = [],
  collidingFiles = [],
  action = 'close',
}) {
  const pct = Math.round(overlapRatio * 100);
  const actionPhrase =
    action === 'draft'
      ? 'converted to draft and labeled'
      : 'closed and labeled';
  const fileList = (collidingFiles.length > 0 ? collidingFiles : sharedFiles)
    .slice(0, 10)
    .map((f) => `- \`${f}\``);

  const lines = [
    SUPERSEDED_COMMENT_MARKER,
    '### Superseded Duplicate Bot Pull Request',
    '',
    `This unapproved bot pull request has been **${actionPhrase} \`${LABEL_SUPERSEDED}\`** because it overlaps (**${pct}%** changed-file overlap) with newer candidate **#${replacementPrNumber}**.`,
    '',
  ];

  if (fileList.length > 0) {
    lines.push('**Overlapping / colliding files:**', '', ...fileList, '');
  }

  lines.push(
    `Human reviewers only need to review **#${replacementPrNumber}**. To prevent automated superseding on a bot PR, add the \`${LABEL_KEEP_OPEN}\` label or submit a human approval review.`,
  );

  return lines.join('\n').trimEnd();
}

/**
 * Render stale warning or closure audit comment for inactive unapproved bot PRs.
 */
export function renderStaleComment({
  phase,
  ageDays,
  staleDays,
  staleGraceDays,
  warnedAtIso,
}) {
  const marker = warnedAtIso
    ? `<!-- conflict-triage-stale:v1 warnedAt=${warnedAtIso} -->`
    : STALE_COMMENT_MARKER;

  if (phase === 'close') {
    return [
      marker,
      '### Stale Bot Pull Request Closed',
      '',
      `This unapproved bot pull request has been inactive for **${Math.floor(ageDays)} day(s)** (exceeding the ${staleDays}-day inactivity window plus ${staleGraceDays}-day grace period) and has been **closed automatically**.`,
      '',
      'Its remote branch is now eligible for cleanup by `branch-cleanup.yml`. Reopen and add the `keep-open` label if this change is still needed.',
    ].join('\n');
  }

  return [
    marker,
    '### Stale Bot Pull Request Warning',
    '',
    `This unapproved bot pull request has been inactive for **${Math.floor(ageDays)} day(s)** (threshold: ${staleDays} days).`,
    '',
    `It will be closed automatically after **${staleGraceDays} day(s)** unless a maintainer reviews/approves it, pushes new activity, or adds the \`${LABEL_KEEP_OPEN}\` label.`,
  ].join('\n');
}

/**
 * Extract the `warnedAt` timestamp from an existing stale warning comment, if present.
 */
export function parseStaleWarningTimestamp(comment) {
  if (!comment || typeof comment.body !== 'string') return null;
  const match = comment.body.match(/<!--\s*conflict-triage-stale:v1(?:\s+warnedAt=([^\s]+))?\s*-->/);
  if (!match) return null;
  if (match[1]) {
    const parsed = Date.parse(match[1]);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (comment.created_at) {
    const parsed = Date.parse(comment.created_at);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Create a lightweight GitHub REST + GraphQL API client using Node's built-in fetch.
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
    async listOpenPullRequests(baseBranch, maxOpenPrs = 50) {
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

    async listReviews(prNumber) {
      const reviews = [];
      let page = 1;
      while (true) {
        const batch = await request(
          'GET',
          `/repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
        );
        if (!Array.isArray(batch) || batch.length === 0) break;
        reviews.push(...batch);
        if (batch.length < 100) break;
        page += 1;
      }
      return reviews;
    },

    async closePullRequest(prNumber) {
      return request('PATCH', `/repos/${owner}/${repo}/pulls/${prNumber}`, { state: 'closed' });
    },

    async convertToDraft(prNumber, nodeId) {
      if (!nodeId) {
        throw new Error(`Cannot convert PR #${prNumber} to draft: missing node_id`);
      }
      const res = await request('POST', '/graphql', {
        query:
          'mutation($pullRequestId: ID!) { convertPullRequestToDraft(input: { pullRequestId: $pullRequestId }) { pullRequest { id isDraft } } }',
        variables: { pullRequestId: nodeId },
      });
      if (res?.errors?.length) {
        const err = new Error(`GraphQL convertPullRequestToDraft failed for PR #${prNumber}: ${JSON.stringify(res.errors)}`);
        err.status = 422;
        throw err;
      }
      return res;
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
      await request('POST', `/repos/${owner}/${repo}/issues/${prNumber}/labels`, { labels });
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
 * Evaluate exemptions for all open PRs, lazily fetching reviews only for non-exempt bot PRs.
 */
async function evaluateExemptions(github, openPrs, botAuthors) {
  const exemptions = new Map();
  for (const pr of openPrs) {
    if (!isBotPullRequest(pr, botAuthors)) {
      exemptions.set(pr.number, { exempt: true, reason: 'human-author' });
      continue;
    }
    if (hasKeepOpenLabel(pr)) {
      exemptions.set(pr.number, { exempt: true, reason: 'keep-open' });
      continue;
    }
    let reviews = [];
    if (typeof github.listReviews === 'function') {
      try {
        reviews = await github.listReviews(pr.number);
      } catch (err) {
        if (err.status === 403) {
          // Fail safe: if we cannot read reviews, treat PR as exempt from close/draft.
          exemptions.set(pr.number, { exempt: true, reason: 'reviews-unreadable' });
          continue;
        }
        throw err;
      }
    }
    exemptions.set(pr.number, isExemptFromAutomation(pr, { reviews, botAuthors }));
  }
  return exemptions;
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
  queueCapInfo = null,
  reviewOrder = [],
}) {
  const existingLabels = new Set(getLabelNames(pr));
  const hasDirect = triageResult.directConflicts.length > 0;
  const hasPairwise = triageResult.pairwiseCollisions.length > 0;
  const isQueueCapped = Boolean(queueCapInfo);

  const labelsToAdd = [];
  if (hasDirect && !existingLabels.has(LABEL_MERGE_CONFLICT)) {
    labelsToAdd.push(LABEL_MERGE_CONFLICT);
  }
  if (hasPairwise && !existingLabels.has(LABEL_PAIRWISE_COLLISION)) {
    labelsToAdd.push(LABEL_PAIRWISE_COLLISION);
  }
  if (isQueueCapped && !existingLabels.has(LABEL_QUEUE_CAPPED)) {
    labelsToAdd.push(LABEL_QUEUE_CAPPED);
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
    if (!isQueueCapped && !pr.draft && existingLabels.has(LABEL_QUEUE_CAPPED)) {
      await github.removeLabel(pr.number, LABEL_QUEUE_CAPPED);
    }

    const comments = await github.listComments(pr.number);
    const existingComment = comments.find(
      (c) => typeof c.body === 'string' && c.body.includes(COMMENT_MARKER),
    );

    if (hasDirect || hasPairwise || isQueueCapped || existingComment) {
      const nextBody = renderTriageComment({
        baseBranch,
        testCommand,
        directConflicts: triageResult.directConflicts,
        pairwiseCollisions: triageResult.pairwiseCollisions,
        queueCapInfo,
        reviewOrder,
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
 * Scheduled stale-bot-PR sweep:
 * - Warns inactive unapproved bot PRs after `staleDays` with `stale` label and warning comment.
 * - Closes warned stale unapproved bot PRs after `staleGraceDays` grace period with an audit comment.
 * - Never touches human-authored PRs, human-approved PRs, or PRs with the `keep-open` label.
 */
export async function runStaleBotPrSweep({
  github,
  baseBranch = 'main',
  maxOpenPrs = 50,
  staleDays = 5,
  staleGraceDays = 2,
  botAuthors = DEFAULT_BOT_AUTHORS,
  now = Date.now(),
}) {
  const cfg = validateConfig({ maxOpenPrs, staleDays, staleGraceDays, mode: 'stale-sweep' });
  const normalizedBots = parseBotAuthors(botAuthors);
  const openPrs = await github.listOpenPullRequests(baseBranch, cfg.maxOpenPrs);
  if (openPrs.length === 0) {
    console.log(`[stale-sweep] No open pull requests targeting ${baseBranch}.`);
    return { evaluated: 0, warnedPrs: [], closedPrs: [], unstaledPrs: [], exemptPrs: [] };
  }

  await github.ensureLabel(LABEL_DEFINITIONS[LABEL_STALE]);

  const exemptions = await evaluateExemptions(github, openPrs, normalizedBots);
  const warnedPrs = [];
  const closedPrs = [];
  const unstaledPrs = [];
  const exemptPrs = [];

  const msPerDay = 24 * 60 * 60 * 1000;
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  const nowIso = new Date(nowMs).toISOString();

  for (const pr of openPrs) {
    const ex = exemptions.get(pr.number);
    if (!ex || ex.exempt) {
      exemptPrs.push(pr.number);
      continue;
    }

    const updatedMs = Date.parse(pr.updated_at || pr.created_at || nowIso);
    const ageDays = Number.isFinite(updatedMs) ? Math.max(0, (nowMs - updatedMs) / msPerDay) : 0;
    const existingLabels = new Set(getLabelNames(pr));

    try {
      if (ageDays < cfg.staleDays) {
        if (existingLabels.has(LABEL_STALE)) {
          await github.removeLabel(pr.number, LABEL_STALE);
          unstaledPrs.push(pr.number);
        }
        continue;
      }

      const comments = await github.listComments(pr.number);
      const staleComment = comments.find(
        (c) => typeof c.body === 'string' && c.body.includes('conflict-triage-stale:v1'),
      );
      const warnedAtMs = parseStaleWarningTimestamp(staleComment);

      const graceElapsed =
        warnedAtMs !== null && (nowMs - warnedAtMs) / msPerDay >= cfg.staleGraceDays;
      const legacyLabeledExpired =
        warnedAtMs === null &&
        existingLabels.has(LABEL_STALE) &&
        ageDays >= cfg.staleDays + cfg.staleGraceDays;

      if (graceElapsed || legacyLabeledExpired) {
        if (!existingLabels.has(LABEL_STALE)) {
          await github.addLabels(pr.number, [LABEL_STALE]);
        }
        const closeBody = renderStaleComment({
          phase: 'close',
          ageDays,
          staleDays: cfg.staleDays,
          staleGraceDays: cfg.staleGraceDays,
          warnedAtIso: warnedAtMs ? new Date(warnedAtMs).toISOString() : nowIso,
        });
        await github.createComment(pr.number, closeBody);
        await github.closePullRequest(pr.number);
        closedPrs.push(pr.number);
      } else {
        if (!existingLabels.has(LABEL_STALE)) {
          await github.addLabels(pr.number, [LABEL_STALE]);
        }
        if (!staleComment) {
          const warnBody = renderStaleComment({
            phase: 'warn',
            ageDays,
            staleDays: cfg.staleDays,
            staleGraceDays: cfg.staleGraceDays,
            warnedAtIso: nowIso,
          });
          await github.createComment(pr.number, warnBody);
        }
        warnedPrs.push(pr.number);
      }
    } catch (err) {
      if (err.status === 403) {
        console.warn(`[stale-sweep] Skipping PR #${pr.number} due to insufficient token permissions (403).`);
        continue;
      }
      throw err;
    }
  }

  console.log(
    `[stale-sweep] Evaluated ${openPrs.length} open PR(s): ` +
      `${warnedPrs.length} warned [${warnedPrs.join(', ')}], ` +
      `${closedPrs.length} closed [${closedPrs.join(', ')}], ` +
      `${exemptPrs.length} exempt.`,
  );

  return {
    evaluated: openPrs.length,
    warnedPrs,
    closedPrs,
    unstaledPrs,
    exemptPrs,
  };
}

/**
 * End-to-end conflict triage and queue governance runner.
 */
export async function runConflictTriage({
  github,
  remoteUrl,
  baseBranch = 'main',
  testCommand = 'npm test',
  maxOpenPrs = 50,
  maxOpenBotPrs = 5,
  maxWorkstreamBotPrs = 1,
  duplicateOverlapThreshold = 0.5,
  supersedeAction = 'close',
  botAuthors = DEFAULT_BOT_AUTHORS,
  eventName = 'push',
  triggerPrNumber = null,
  token = '',
  gitDirOverride = null,
}) {
  const cfg = validateConfig({
    maxOpenPrs,
    maxOpenBotPrs,
    maxWorkstreamBotPrs,
    duplicateOverlapThreshold,
    supersedeAction,
    mode: 'triage',
  });
  const normalizedBots = parseBotAuthors(botAuthors);

  const openPrs = await github.listOpenPullRequests(baseBranch, cfg.maxOpenPrs);
  if (openPrs.length === 0) {
    console.log(`[conflict-triage] No open pull requests targeting ${baseBranch}.`);
    return {
      evaluated: 0,
      directConflictPrs: [],
      pairwiseCollisionPrs: [],
      supersededPrs: [],
      queueCappedPrs: [],
      reviewOrder: [],
    };
  }

  await github.ensureLabel(LABEL_DEFINITIONS[LABEL_MERGE_CONFLICT]);
  await github.ensureLabel(LABEL_DEFINITIONS[LABEL_PAIRWISE_COLLISION]);
  await github.ensureLabel(LABEL_DEFINITIONS[LABEL_QUEUE_CAPPED]);
  await github.ensureLabel(LABEL_DEFINITIONS[LABEL_SUPERSEDED]);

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

    const exemptions = await evaluateExemptions(github, openPrs, normalizedBots);

    // 1. Plan and execute duplicate bot PR superseding (never affects exempt PRs).
    const supersededPlan = planDuplicateSuperseding({
      openPrs,
      simulation,
      exemptions,
      duplicateOverlapThreshold: cfg.duplicateOverlapThreshold,
    });

    const supersededNumbers = new Set();
    const closedNumbers = new Set();
    const supersededPrs = [];

    for (const [prNumber, info] of supersededPlan.entries()) {
      const pr = openPrs.find((p) => p.number === prNumber);
      if (!pr) continue;
      const existingLabels = new Set(getLabelNames(pr));
      try {
        if (!existingLabels.has(LABEL_SUPERSEDED)) {
          await github.addLabels(pr.number, [LABEL_SUPERSEDED]);
        }

        const comments = await github.listComments(pr.number);
        const existingAudit = comments.find(
          (c) => typeof c.body === 'string' && c.body.includes(SUPERSEDED_COMMENT_MARKER),
        );
        const auditBody = renderSupersededComment({
          replacementPrNumber: info.replacementPrNumber,
          overlapRatio: info.overlapRatio,
          sharedFiles: info.sharedFiles,
          collidingFiles: info.collidingFiles,
          action: cfg.supersedeAction,
        });
        if (existingAudit) {
          if (existingAudit.body.trim() !== auditBody.trim()) {
            await github.updateComment(existingAudit.id, auditBody);
          }
        } else {
          await github.createComment(pr.number, auditBody);
        }

        if (cfg.supersedeAction === 'close') {
          await github.closePullRequest(pr.number);
          closedNumbers.add(pr.number);
        } else if (!pr.draft) {
          await github.convertToDraft(pr.number, pr.node_id);
          pr.draft = true;
        }
        supersededNumbers.add(pr.number);
        supersededPrs.push(pr.number);
      } catch (err) {
        if (err.status === 403) {
          console.warn(`[conflict-triage] Skipping supersede action for PR #${pr.number} (403).`);
          continue;
        }
        throw err;
      }
    }

    // 2. Plan and execute per-workstream and per-repository bot WIP caps.
    const cappedPlan = planQueueCaps({
      openPrs,
      simulation,
      exemptions,
      supersededNumbers,
      maxOpenBotPrs: cfg.maxOpenBotPrs,
      maxWorkstreamBotPrs: cfg.maxWorkstreamBotPrs,
    });

    const cappedNumbers = new Set();
    const queueCappedPrs = [];

    for (const [prNumber] of cappedPlan.entries()) {
      const pr = openPrs.find((p) => p.number === prNumber);
      if (!pr) continue;
      try {
        if (!pr.draft) {
          await github.convertToDraft(pr.number, pr.node_id);
          pr.draft = true;
        }
        cappedNumbers.add(pr.number);
        queueCappedPrs.push(pr.number);
      } catch (err) {
        if (err.status === 403) {
          console.warn(`[conflict-triage] Skipping draft conversion for PR #${pr.number} (403).`);
          continue;
        }
        throw err;
      }
    }

    // 3. Build deterministic review-order summary for active PRs.
    const reviewOrder = buildReviewOrder({
      openPrs,
      simulation,
      exemptions,
      closedNumbers,
      cappedNumbers,
    });

    // 4. Determine which remaining open PRs need label/comment synchronization.
    const targetPrNumbers = new Set();
    if (eventName === 'pull_request' && triggerPrNumber) {
      targetPrNumbers.add(triggerPrNumber);
      const triggerResult = simulation.get(triggerPrNumber);
      if (triggerResult) {
        for (const c of triggerResult.pairwiseCollisions) {
          targetPrNumbers.add(c.prNumber);
        }
      }
      for (const pr of openPrs) {
        const labels = getLabelNames(pr);
        if (labels.includes(LABEL_PAIRWISE_COLLISION) || labels.includes(LABEL_QUEUE_CAPPED)) {
          targetPrNumbers.add(pr.number);
        }
      }
      for (const num of cappedNumbers) {
        targetPrNumbers.add(num);
      }
      for (const info of supersededPlan.values()) {
        targetPrNumbers.add(info.replacementPrNumber);
      }
    } else {
      for (const pr of openPrs) {
        targetPrNumbers.add(pr.number);
      }
    }

    const directConflictPrs = [];
    const pairwiseCollisionPrs = [];

    for (const pr of openPrs) {
      if (closedNumbers.has(pr.number)) continue;

      const rawResult = simulation.get(pr.number);
      if (!rawResult) continue;

      // Filter out PRs closed as superseded during this run so surviving PRs reflect accurate active collisions.
      const effectiveResult = {
        ...rawResult,
        pairwiseCollisions: rawResult.pairwiseCollisions.filter((c) => !closedNumbers.has(c.prNumber)),
      };

      if (effectiveResult.directConflicts.length > 0) directConflictPrs.push(pr.number);
      if (effectiveResult.pairwiseCollisions.length > 0) pairwiseCollisionPrs.push(pr.number);

      if (targetPrNumbers.has(pr.number)) {
        await syncPullRequestTriage({
          github,
          pr,
          triageResult: effectiveResult,
          baseBranch,
          testCommand,
          queueCapInfo: cappedPlan.get(pr.number) || null,
          reviewOrder,
        });
      }
    }

    console.log(
      `[conflict-triage] Evaluated ${openPrs.length} open PR(s): ` +
        `${directConflictPrs.length} direct conflict(s) [${directConflictPrs.join(', ')}], ` +
        `${pairwiseCollisionPrs.length} pairwise collision(s) [${pairwiseCollisionPrs.join(', ')}], ` +
        `${supersededPrs.length} superseded [${supersededPrs.join(', ')}], ` +
        `${queueCappedPrs.length} queue-capped [${queueCappedPrs.join(', ')}].`,
    );

    return {
      evaluated: openPrs.length,
      directConflictPrs,
      pairwiseCollisionPrs,
      supersededPrs,
      queueCappedPrs,
      reviewOrder,
      simulation,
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

  const modeArgIdx = process.argv.indexOf('--mode');
  const mode =
    (modeArgIdx !== -1 && process.argv[modeArgIdx + 1]) ||
    process.env.TRIAGE_MODE ||
    'triage';

  const cfg = validateConfig({
    maxOpenPrs: process.env.MAX_OPEN_PRS || '50',
    maxOpenBotPrs: process.env.MAX_OPEN_BOT_PRS || '5',
    maxWorkstreamBotPrs: process.env.MAX_WORKSTREAM_BOT_PRS || '1',
    duplicateOverlapThreshold: process.env.DUPLICATE_OVERLAP_THRESHOLD || '0.5',
    supersedeAction: process.env.SUPERSEDE_ACTION || 'close',
    staleDays: process.env.STALE_DAYS || '5',
    staleGraceDays: process.env.STALE_GRACE_DAYS || '2',
    mode,
  });

  const [owner, repo] = repository.split('/');
  const baseBranch = process.env.BASE_BRANCH || 'main';
  const testCommand = process.env.TEST_COMMAND || 'npm test';
  const eventName = process.env.GITHUB_EVENT_NAME || 'push';
  const triggerPrNumber = process.env.PR_NUMBER ? Number.parseInt(process.env.PR_NUMBER, 10) : null;
  const botAuthors = process.env.BOT_AUTHORS || DEFAULT_BOT_AUTHORS;

  const github = createGitHubClient({ owner, repo, token });

  if (cfg.mode === 'stale-sweep') {
    await runStaleBotPrSweep({
      github,
      baseBranch,
      maxOpenPrs: cfg.maxOpenPrs,
      staleDays: cfg.staleDays,
      staleGraceDays: cfg.staleGraceDays,
      botAuthors,
    });
    return;
  }

  const remoteUrl = `https://github.com/${owner}/${repo}.git`;

  await runConflictTriage({
    github,
    remoteUrl,
    baseBranch,
    testCommand,
    maxOpenPrs: cfg.maxOpenPrs,
    maxOpenBotPrs: cfg.maxOpenBotPrs,
    maxWorkstreamBotPrs: cfg.maxWorkstreamBotPrs,
    duplicateOverlapThreshold: cfg.duplicateOverlapThreshold,
    supersedeAction: cfg.supersedeAction,
    botAuthors,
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
