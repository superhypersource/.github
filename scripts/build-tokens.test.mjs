import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileArtifacts, runBuild, validateAndFlattenDtcg } from './build-tokens.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_PATH = path.join(REPO_ROOT, 'design', 'tokens.dtcg.json');

test('design/tokens.dtcg.json validates against W3C DTCG structure and defines all semantic categories', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const flattened = validateAndFlattenDtcg(doc);
  assert.ok(flattened.length >= 30, 'Expected at least 30 semantic tokens');

  const keys = new Set(flattened.map((t) => t.key));
  for (const required of [
    'color.surface.void',
    'color.surface.card',
    'color.text.primary',
    'color.border.default',
    'color.status.success',
    'color.status.warning',
    'color.status.error',
    'spacing.sm',
    'spacing.md',
    'radius.sm',
    'radius.default',
    'typography.fontFamily.sans',
    'typography.fontFamily.mono',
  ]) {
    assert.ok(keys.has(required), `Missing required token "${required}"`);
  }
});

test('compileArtifacts is deterministic and produces CSS, JSON, Tailwind preset, and per-repo aliases', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const first = compileArtifacts(doc);
  const second = compileArtifacts(doc);
  assert.deepEqual(first, second);

  assert.ok(first['tokens.css'].includes('--shs-color-surface-void: #09090B;'));
  assert.ok(first['tokens.css'].includes('--shs-color-surface-void-rgb: 9 9 11;'));
  assert.ok(first['tailwind.preset.js'].includes('var(--shs-color-surface-void-rgb)'));
  assert.ok(!/#[0-9a-fA-F]{6}/.test(first['tailwind.preset.js']), 'Tailwind preset must not hardcode hex literals');

  // Product accents
  assert.ok(first['aliases/repostitch.css'].includes('--shs-color-accent-primary: #8B5CF6;'));
  assert.ok(first['aliases/hypergit.css'].includes('--shs-color-accent-primary: #22d3ee;'));
  assert.ok(first['aliases/super-cli.css'].includes('--shs-color-accent-primary: #10b981;'));
  assert.ok(first['aliases/devstack-box.css'].includes('--shs-color-accent-primary: #38BDF8;'));

  // Legacy alias mappings
  assert.ok(first['aliases/repostitch.css'].includes('--color-background: var(--shs-color-surface-void);'));
  assert.ok(first['aliases/hypergit.css'].includes('--hg-bg-void: var(--shs-color-surface-void);'));
  assert.ok(first['aliases/super-cli.css'].includes('--bg-void: var(--shs-color-surface-void);'));

  // Shared CSS primitives layer
  const primitives = first['primitives.css'];
  assert.ok(primitives, 'Expected primitives.css artifact');
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(primitives), 'primitives.css must not hardcode hex literals');
  for (const selector of [
    '.shs-tooltip',
    '.shs-alert',
    '.shs-alert--error',
    '.shs-alert--warning',
    '.shs-spinner',
    '.shs-select',
    '.shs-textarea',
    '.shs-checkbox',
  ]) {
    assert.ok(primitives.includes(selector), `Expected primitives.css to define ${selector}`);
    assert.ok(first['static/super-cli.tokens.css'].includes(selector), `Expected static/super-cli.tokens.css to bundle ${selector}`);
    assert.ok(first['static/devstack-box.tokens.css'].includes(selector), `Expected static/devstack-box.tokens.css to bundle ${selector}`);
  }
});

test('committed packages/tokens/dist artifacts match fresh compilation', () => {
  assert.doesNotThrow(() => runBuild({ check: true }));
});
