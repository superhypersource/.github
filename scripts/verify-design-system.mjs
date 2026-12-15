#!/usr/bin/env node
/**
 * Zero-dependency design-system verification script for superhypersource repositories.
 *
 * Verifies:
 *   1. Vendored token files match canonical upstream artifacts in .github/packages/tokens/dist/
 *   2. No hardcoded hex color literals outside approved token/alias files (diff mode or full scan)
 *
 * Usage:
 *   node scripts/verify-design-system.mjs \
 *     --repo <path> \
 *     --upstream-dist <path> \
 *     [--token-map "local/path=upstream/rel.css,..."] \
 *     [--check-hex] \
 *     [--base <git-ref>] \
 *     [--hex-allowlist "path/a,dir/b/"]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STYLE_AND_COMPONENT_EXTENSIONS = new Set([
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.html',
  '.vue',
  '.svelte',
]);

const DEFAULT_IGNORED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-cli',
  'build',
  'coverage',
  '.next',
  'out',
]);

const DEFAULT_HEX_ALLOWLIST = [
  'design/tokens/',
  'design/tokens.css',
  'design/tokens.json',
  'design/hypergit.css',
  'site/tokens.css',
  'packages/tokens/dist/',
  'src/design-system/tokens.ts',
];

const HEX_COLOR_RE = /(?<![A-Za-z0-9_&#])#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F_-])/g;

function normalizeNewlines(text) {
  return text.replace(/\r\n/g, '\n');
}

export function parseListInput(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function parseTokenMappings(raw) {
  const entries = parseListInput(raw);
  const mappings = [];
  for (const entry of entries) {
    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0 || eqIdx === entry.length - 1) {
      throw new Error(`Invalid token mapping "${entry}". Expected "local/path=upstream/rel-path".`);
    }
    const localPath = entry.slice(0, eqIdx).trim();
    const upstreamPath = entry.slice(eqIdx + 1).trim();
    mappings.push({ localPath, upstreamPath });
  }
  return mappings;
}

export function verifyTokenSync({ repoDir, upstreamDistDir, mappings }) {
  const errors = [];
  const checked = [];

  for (const { localPath, upstreamPath } of mappings) {
    const absLocal = path.resolve(repoDir, localPath);
    const absUpstream = path.resolve(upstreamDistDir, upstreamPath);

    if (!fs.existsSync(absUpstream)) {
      errors.push(`Upstream token artifact not found: ${upstreamPath} (${absUpstream})`);
      continue;
    }
    if (!fs.existsSync(absLocal)) {
      errors.push(`Missing vendored token file: ${localPath} (expected sync with ${upstreamPath})`);
      continue;
    }

    const localContent = normalizeNewlines(fs.readFileSync(absLocal, 'utf8'));
    const upstreamContent = normalizeNewlines(fs.readFileSync(absUpstream, 'utf8'));

    if (localContent !== upstreamContent) {
      errors.push(
        `Vendored token file drifted from upstream: ${localPath} does not match packages/tokens/dist/${upstreamPath}`
      );
      continue;
    }

    checked.push({ localPath, upstreamPath });
  }

  return { ok: errors.length === 0, checked, errors };
}

function normalizePosix(relPath) {
  return relPath.split(path.sep).join('/').replace(/^\.\//, '');
}

export function isAllowlistedPath(relPath, allowlist = []) {
  const posix = normalizePosix(relPath);
  const combined = [...DEFAULT_HEX_ALLOWLIST, ...allowlist];
  for (const rawRule of combined) {
    const rule = normalizePosix(rawRule);
    if (!rule) continue;
    if (rule.endsWith('/')) {
      if (posix.startsWith(rule)) return true;
    } else if (rule.endsWith('/**')) {
      const prefix = rule.slice(0, -2);
      if (posix.startsWith(prefix)) return true;
    } else if (posix === rule) {
      return true;
    }
  }
  return false;
}

export function isScannableFile(relPath) {
  const posix = normalizePosix(relPath);
  const segments = posix.split('/');
  if (segments.some((seg) => DEFAULT_IGNORED_SEGMENTS.has(seg))) {
    return false;
  }
  const base = segments[segments.length - 1] || '';
  if (/\.(test|spec|min)\.[^.]+$/i.test(base)) {
    return false;
  }
  const ext = path.extname(base).toLowerCase();
  return STYLE_AND_COMPONENT_EXTENSIONS.has(ext);
}

export function findHexLiteralsInLine(line) {
  if (!line || !line.includes('#')) return [];
  // Ignore HTML <meta name="theme-color" content="#..."> tags
  if (/<meta\b[^>]*name=["']theme-color["'][^>]*>/i.test(line)) {
    return [];
  }

  // Strip comments and URL/SVG fragment references before scanning
  const sanitized = line
    .replace(/\/\*.*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/g, ' ')
    .replace(/\s+\/\/.*$/g, ' ')
    .replace(/url\(\s*['"]?#[A-Za-z0-9_-]+['"]?\s*\)/gi, ' ')
    .replace(/\b(?:href|src|id|xlink:href)\s*=\s*["']#[A-Za-z0-9_-]+["']/gi, ' ');

  const matches = [];
  HEX_COLOR_RE.lastIndex = 0;
  let match;
  while ((match = HEX_COLOR_RE.exec(sanitized)) !== null) {
    matches.push(match[0]);
  }
  return matches;
}

function getDiffAddedLines(repoDir, baseRef) {
  const runDiff = (range) =>
    execFileSync('git', ['-C', repoDir, 'diff', '--no-color', '-U0', range], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  let diffOutput;
  try {
    diffOutput = runDiff(`${baseRef}...HEAD`);
  } catch {
    diffOutput = runDiff(`${baseRef}..HEAD`);
  }

  const added = [];
  let currentFile = null;
  let currentLine = 0;

  for (const rawLine of normalizeNewlines(diffOutput).split('\n')) {
    if (rawLine.startsWith('+++ b/')) {
      currentFile = rawLine.slice(6).trim();
      continue;
    }
    if (rawLine.startsWith('+++ /dev/null')) {
      currentFile = null;
      continue;
    }
    if (rawLine.startsWith('@@ ')) {
      const hunkMatch = /\+(\d+)(?:,\d+)?/.exec(rawLine);
      currentLine = hunkMatch ? Number.parseInt(hunkMatch[1], 10) : 0;
      continue;
    }
    if (!currentFile) continue;
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      added.push({ file: currentFile, line: currentLine, text: rawLine.slice(1) });
      currentLine += 1;
    }
  }

  return added;
}

function listTrackedFiles(repoDir) {
  try {
    const out = execFileSync('git', ['-C', repoDir, 'ls-files'], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return normalizeNewlines(out)
      .split('\n')
      .map((f) => f.trim())
      .filter(Boolean);
  } catch {
    // Fallback to recursive filesystem walk if not a git repo
    const results = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (DEFAULT_IGNORED_SEGMENTS.has(entry.name)) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
        } else if (entry.isFile()) {
          results.push(normalizePosix(path.relative(repoDir, abs)));
        }
      }
    };
    walk(repoDir);
    return results;
  }
}

export function scanHardcodedHex({ repoDir, baseRef = '', allowlist = [] }) {
  const violations = [];
  let scannedCount = 0;

  if (baseRef) {
    const addedLines = getDiffAddedLines(repoDir, baseRef);
    const seenFiles = new Set();
    for (const entry of addedLines) {
      if (!isScannableFile(entry.file) || isAllowlistedPath(entry.file, allowlist)) {
        continue;
      }
      seenFiles.add(entry.file);
      const matches = findHexLiteralsInLine(entry.text);
      for (const hex of matches) {
        violations.push({
          file: entry.file,
          line: entry.line,
          hex,
          snippet: entry.text.trim(),
        });
      }
    }
    scannedCount = seenFiles.size;
  } else {
    const files = listTrackedFiles(repoDir);
    for (const relPath of files) {
      if (!isScannableFile(relPath) || isAllowlistedPath(relPath, allowlist)) {
        continue;
      }
      const absPath = path.resolve(repoDir, relPath);
      if (!fs.existsSync(absPath)) continue;
      scannedCount += 1;
      const lines = normalizeNewlines(fs.readFileSync(absPath, 'utf8')).split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const matches = findHexLiteralsInLine(lines[i]);
        for (const hex of matches) {
          violations.push({
            file: relPath,
            line: i + 1,
            hex,
            snippet: lines[i].trim(),
          });
        }
      }
    }
  }

  return { ok: violations.length === 0, scannedCount, violations };
}

function parseArgs(argv) {
  const options = {
    repoDir: process.cwd(),
    upstreamDistDir: '',
    tokenMapRaw: '',
    checkHex: false,
    baseRef: '',
    hexAllowlistRaw: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo') {
      options.repoDir = argv[++i] || '';
    } else if (arg === '--upstream-dist') {
      options.upstreamDistDir = argv[++i] || '';
    } else if (arg === '--token-map') {
      options.tokenMapRaw = argv[++i] || '';
    } else if (arg === '--check-hex') {
      options.checkHex = true;
    } else if (arg === '--base') {
      options.baseRef = argv[++i] || '';
    } else if (arg === '--hex-allowlist') {
      options.hexAllowlistRaw = argv[++i] || '';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

export function runVerify(options) {
  const repoDir = path.resolve(options.repoDir || process.cwd());
  const mappings = parseTokenMappings(options.tokenMapRaw);
  let hasFailure = false;

  if (mappings.length > 0) {
    if (!options.upstreamDistDir) {
      throw new Error('--upstream-dist is required when --token-map is provided.');
    }
    const tokenResult = verifyTokenSync({
      repoDir,
      upstreamDistDir: path.resolve(options.upstreamDistDir),
      mappings,
    });
    if (!tokenResult.ok) {
      hasFailure = true;
      for (const err of tokenResult.errors) {
        console.error(`::error::${err}`);
      }
    } else {
      console.log(
        `[verify-design-system] Token sync OK — ${tokenResult.checked.length} vendored token file(s) match upstream.`
      );
    }
  }

  if (options.checkHex) {
    const allowlist = parseListInput(options.hexAllowlistRaw);
    const hexResult = scanHardcodedHex({
      repoDir,
      baseRef: options.baseRef,
      allowlist,
    });
    if (!hexResult.ok) {
      hasFailure = true;
      for (const v of hexResult.violations) {
        console.error(
          `::error file=${v.file},line=${v.line}::Hardcoded hex color "${v.hex}" found outside approved token/alias files (${v.file}:${v.line})`
        );
      }
    } else {
      const modeLabel = options.baseRef ? `diff against ${options.baseRef}` : 'full scan';
      console.log(
        `[verify-design-system] Hex color check OK (${modeLabel}) — 0 violations across ${hexResult.scannedCount} scanned file(s).`
      );
    }
  }

  return !hasFailure;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const ok = runVerify(options);
    if (!ok) {
      process.exit(1);
    }
  } catch (error) {
    console.error(`[verify-design-system] Error: ${error.message}`);
    process.exit(1);
  }
}
