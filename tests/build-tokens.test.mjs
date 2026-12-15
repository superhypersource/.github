import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileArtifacts, runBuild } from '../scripts/build-tokens.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_PATH = path.join(REPO_ROOT, 'design', 'tokens.dtcg.json');

test('compileArtifacts emits prefers-reduced-motion duration overrides in tokens.css', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const artifacts = compileArtifacts(doc);
  const tokensCss = artifacts['tokens.css'];

  assert.match(tokensCss, /@media \(prefers-reduced-motion: reduce\) \{/);
  assert.match(tokensCss, /--shs-motion-duration-state-change:\s*0ms;/);
  assert.match(tokensCss, /--shs-motion-duration-surface-enter:\s*0ms;/);
  assert.match(tokensCss, /--shs-motion-duration-surface-exit:\s*0ms;/);

  // Base :root declarations remain non-zero when reduced motion is not active.
  assert.match(tokensCss, /--shs-motion-duration-state-change:\s*150ms;/);
  assert.match(tokensCss, /--shs-motion-duration-surface-enter:\s*250ms;/);
  assert.match(tokensCss, /--shs-motion-duration-surface-exit:\s*150ms;/);
});

test('committed token artifacts match design/tokens.dtcg.json', () => {
  assert.doesNotThrow(() => runBuild({ check: true }));
});
