import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkTokenCompliance } from '../scripts/check-token-compliance.mjs';

function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shs-token-check-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('checkTokenCompliance passes for a compliant repo using @superhypersource/tokens and --shs-*', () => {
  const repoDir = makeTempRepo({
    'package.json': JSON.stringify({
      name: 'demo-app',
      dependencies: { '@superhypersource/tokens': '^1.0.0' },
    }),
    'src/index.css': `
      @import '@superhypersource/tokens/tokens.css';
      body { background: var(--shs-color-surface-void); color: var(--shs-color-text-primary); }
    `,
    'site/index.html': `
      <!doctype html>
      <html>
        <head><meta name="theme-color" content="#38BDF8" /></head>
        <body><a href="#features">Features</a></body>
      </html>
    `,
  });

  const result = checkTokenCompliance({ repoDir });
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.equal(result.hexViolations.length, 0);
  assert.ok(result.shsRefCount >= 2);
});

test('checkTokenCompliance fails when @superhypersource/tokens is missing from package.json', () => {
  const repoDir = makeTempRepo({
    'package.json': JSON.stringify({ name: 'demo-app', dependencies: {} }),
    'src/index.css': 'body { background: var(--shs-color-surface-void); }\n',
  });

  const result = checkTokenCompliance({ repoDir });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('@superhypersource/tokens')));
});

test('checkTokenCompliance fails when raw hex colors are introduced in CSS or HTML', () => {
  const repoDir = makeTempRepo({
    'package.json': JSON.stringify({
      name: 'demo-app',
      dependencies: { '@superhypersource/tokens': '^1.0.0' },
    }),
    'src/index.css': `
      body {
        background: var(--shs-color-surface-void);
        color: #ff00aa;
      }
    `,
  });

  const result = checkTokenCompliance({ repoDir });
  assert.equal(result.ok, false);
  assert.equal(result.hexViolations.length, 1);
  assert.equal(result.hexViolations[0].file, 'src/index.css');
  assert.deepEqual(result.hexViolations[0].matches, ['#ff00aa']);
});

test('checkTokenCompliance fails when zero --shs-* variables or token imports exist', () => {
  const repoDir = makeTempRepo({
    'package.json': JSON.stringify({
      name: 'demo-app',
      dependencies: { '@superhypersource/tokens': '^1.0.0' },
    }),
    'src/index.css': 'body { margin: 0; }\n',
  });

  const result = checkTokenCompliance({ repoDir });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('--shs-*')));
});
