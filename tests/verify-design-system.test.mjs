import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  findHexLiteralsInLine,
  isAllowlistedPath,
  parseTokenMappings,
  scanHardcodedHex,
  verifyTokenSync,
} from '../scripts/verify-design-system.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('parseTokenMappings parses comma and newline separated local=upstream pairs', () => {
  const mappings = parseTokenMappings('design/tokens/tokens.css=tokens.css\ndesign/tokens/app.css=aliases/app.css');
  assert.deepEqual(mappings, [
    { localPath: 'design/tokens/tokens.css', upstreamPath: 'tokens.css' },
    { localPath: 'design/tokens/app.css', upstreamPath: 'aliases/app.css' },
  ]);
  assert.throws(() => parseTokenMappings('invalid-without-equals'), /Invalid token mapping/);
});

test('verifyTokenSync passes when vendored tokens match upstream and fails on drift or missing file', () => {
  const root = makeTempDir('shs-token-sync-');
  const repoDir = path.join(root, 'repo');
  const upstreamDir = path.join(root, 'dist');
  fs.mkdirSync(path.join(repoDir, 'design'), { recursive: true });
  fs.mkdirSync(path.join(upstreamDir, 'static'), { recursive: true });

  const canonical = ':root {\n  --shs-color-surface-void: #09090B;\n}\n';
  fs.writeFileSync(path.join(upstreamDir, 'tokens.css'), canonical, 'utf8');
  fs.writeFileSync(path.join(upstreamDir, 'static', 'app.tokens.css'), canonical, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'design', 'tokens.css'), canonical, 'utf8');

  const okRes = verifyTokenSync({
    repoDir,
    upstreamDistDir: upstreamDir,
    mappings: [{ localPath: 'design/tokens.css', upstreamPath: 'tokens.css' }],
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.checked.length, 1);

  // Drift
  fs.writeFileSync(path.join(repoDir, 'design', 'tokens.css'), ':root { --shs-color-surface-void: #000000; }\n', 'utf8');
  const driftRes = verifyTokenSync({
    repoDir,
    upstreamDistDir: upstreamDir,
    mappings: [{ localPath: 'design/tokens.css', upstreamPath: 'tokens.css' }],
  });
  assert.equal(driftRes.ok, false);
  assert.match(driftRes.errors[0], /drifted from upstream/);

  // Missing local file
  const missingRes = verifyTokenSync({
    repoDir,
    upstreamDistDir: upstreamDir,
    mappings: [{ localPath: 'site/tokens.css', upstreamPath: 'static/app.tokens.css' }],
  });
  assert.equal(missingRes.ok, false);
  assert.match(missingRes.errors[0], /Missing vendored token file/);
});

test('findHexLiteralsInLine detects hex colors while ignoring comments, URLs, entities, and theme-color meta', () => {
  assert.deepEqual(findHexLiteralsInLine('  color: #ff00aa;'), ['#ff00aa']);
  assert.deepEqual(findHexLiteralsInLine('  background: #09090B80; border: 1px solid #fff;'), ['#09090B80', '#fff']);
  assert.deepEqual(findHexLiteralsInLine('  /* #123456 */ color: var(--shs-color-text-primary);'), []);
  assert.deepEqual(findHexLiteralsInLine('  <meta name="theme-color" content="#38BDF8" />'), []);
  assert.deepEqual(findHexLiteralsInLine('  <a href="#abc">Link &#39;</a>'), []);
  assert.deepEqual(findHexLiteralsInLine('  fill: url(#abc123);'), []);
});

test('scanHardcodedHex reports exact file and line number in git diff mode and respects allowlists', () => {
  const repoDir = makeTempDir('shs-hex-diff-');
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'ci@superhypersource.org']);
  git(repoDir, ['config', 'user.name', 'CI Test']);

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'design'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'app.css'), '.legacy {\n  color: #111111;\n}\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'design', 'tokens.css'), ':root {\n  --shs-bg: #09090B;\n}\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'base commit']);
  const baseSha = git(repoDir, ['rev-parse', 'HEAD']).trim();

  // Add a hardcoded hex color in src/app.css (line 4) and in allowlisted design/tokens.css
  fs.writeFileSync(
    path.join(repoDir, 'src', 'app.css'),
    '.legacy {\n  color: #111111;\n}\n.added {\n  background: #ff00ff;\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repoDir, 'design', 'tokens.css'),
    ':root {\n  --shs-bg: #09090B;\n  --shs-accent: #22d3ee;\n}\n',
    'utf8'
  );
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'add hardcoded color']);

  const diffRes = scanHardcodedHex({ repoDir, baseRef: baseSha });
  assert.equal(diffRes.ok, false);
  assert.equal(diffRes.violations.length, 1);
  assert.equal(diffRes.violations[0].file, 'src/app.css');
  assert.equal(diffRes.violations[0].line, 5);
  assert.equal(diffRes.violations[0].hex, '#ff00ff');

  // Allowlisting src/app.css suppresses the violation
  assert.equal(isAllowlistedPath('design/tokens.css'), true);
  const allowlistedRes = scanHardcodedHex({ repoDir, baseRef: baseSha, allowlist: ['src/app.css'] });
  assert.equal(allowlistedRes.ok, true);
});
