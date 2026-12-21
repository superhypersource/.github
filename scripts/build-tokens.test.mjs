import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compileArtifacts,
  computeContrastRatio,
  runBuild,
  validateAndFlattenDtcg,
  validateWcagContrast,
} from './build-tokens.mjs';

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
    'color.border.hover',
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

test('WCAG 2.2 AA contrast validator passes on canonical tokens and rejects failing text or border pairs', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const flattened = validateAndFlattenDtcg(doc);
  const products = doc.$extensions?.['org.superhypersource.products'] || {};

  assert.equal(computeContrastRatio('#FFFFFF', '#000000'), 21);
  const result = validateWcagContrast(flattened, products);
  assert.ok(result.checkedPairs >= 52, `Expected at least 52 checked pairs, got ${result.checkedPairs}`);

  // Mutating text.muted to low-contrast #71717A must fail WCAG 1.4.3 (>= 4.5:1)
  const badTextDoc = structuredClone(doc);
  badTextDoc.color.text.muted.$value = '#71717A';
  assert.throws(
    () => compileArtifacts(badTextDoc),
    /WCAG 2\.2 AA contrast validation failed.*color\.text\.muted.*WCAG 1\.4\.3/s
  );

  // Mutating border.subtle to low-contrast #27272A must fail WCAG 1.4.11 (>= 3.0:1)
  const badBorderDoc = structuredClone(doc);
  badBorderDoc.color.border.subtle.$value = '#27272A';
  assert.throws(
    () => compileArtifacts(badBorderDoc),
    /WCAG 2\.2 AA contrast validation failed.*color\.border\.subtle.*WCAG 1\.4\.11/s
  );
});

test('compileArtifacts is deterministic and produces CSS, JSON, Tailwind preset, and per-repo aliases', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const first = compileArtifacts(doc);
  const second = compileArtifacts(doc);
  assert.deepEqual(first, second);

  assert.ok(first['tokens.css'].includes('--shs-color-surface-void: #09090B;'));
  assert.ok(first['tokens.css'].includes('--shs-color-surface-void-rgb: 9 9 11;'));
  assert.ok(first['tokens.css'].includes('--shs-color-border-hover: #9494A0;'));
  assert.ok(first['tailwind.preset.js'].includes('var(--shs-color-surface-void-rgb)'));
  assert.ok(!/#[0-9a-fA-F]{6}/.test(first['tailwind.preset.js']), 'Tailwind preset must not hardcode hex literals');

  // Product accents
  assert.ok(first['aliases/repostitch.css'].includes('--shs-color-accent-primary: #8B5CF6;'));
  assert.ok(first['aliases/hypergit.css'].includes('--shs-color-accent-primary: #22d3ee;'));
  assert.ok(first['aliases/super-cli.css'].includes('--shs-color-accent-primary: #10b981;'));
  assert.ok(first['aliases/devstack-box.css'].includes('--shs-color-accent-primary: #38BDF8;'));

  // Legacy alias mappings including --hg-border-hover
  assert.ok(first['aliases/repostitch.css'].includes('--color-background: var(--shs-color-surface-void);'));
  assert.ok(first['aliases/hypergit.css'].includes('--hg-bg-void: var(--shs-color-surface-void);'));
  assert.ok(first['aliases/hypergit.css'].includes('--hg-border-hover: var(--shs-color-border-hover);'));
  assert.ok(first['aliases/super-cli.css'].includes('--bg-void: var(--shs-color-surface-void);'));
});

test('committed packages/tokens/dist artifacts match fresh compilation', () => {
  assert.doesNotThrow(() => runBuild({ check: true }));
});
