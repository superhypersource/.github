import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileArtifacts, runBuild, validateAndFlattenDtcg } from './build-tokens.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_PATH = path.join(REPO_ROOT, 'design', 'tokens.dtcg.json');
const DESIGN_DOC_PATH = path.join(REPO_ROOT, 'design', 'DESIGN.md');

function relativeLuminance(hex) {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  assert.ok(match, `Expected 6-digit hex color, got "${hex}"`);
  const intVal = Number.parseInt(match[1], 16);
  const channels = [(intVal >> 16) & 255, (intVal >> 8) & 255, intVal & 255].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('design/tokens.dtcg.json validates against W3C DTCG structure and defines all semantic categories', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const flattened = validateAndFlattenDtcg(doc);
  assert.ok(flattened.length >= 60, 'Expected at least 60 semantic and GitHub palette tokens');

  const keys = new Set(flattened.map((t) => t.key));
  for (const required of [
    'color.surface.void',
    'color.surface.card',
    'color.text.primary',
    'color.border.default',
    'color.accent.primary',
    'color.accent.onPrimary',
    'color.accent.primaryDeep',
    'color.accent.primaryBright',
    'color.accent.link',
    'color.status.success',
    'color.status.warning',
    'color.status.error',
    'color.github.canvas',
    'color.github.surfaceSoft',
    'color.github.surfaceDark',
    'color.github.surfaceDarkRaised',
    'spacing.xxs',
    'spacing.xs',
    'spacing.sm',
    'spacing.md',
    'spacing.lg',
    'spacing.xl',
    'spacing.xxl',
    'spacing.section',
    'radius.none',
    'radius.xs',
    'radius.sm',
    'radius.default',
    'radius.md',
    'radius.lg',
    'radius.xl',
    'radius.xxl',
    'radius.full',
    'elevation.shadow.none',
    'elevation.borderWidth.hairline',
    'elevation.borderWidth.accentRule',
    'typography.fontFamily.sans',
    'typography.fontFamily.mono',
    'typography.fontWeight.display',
    'typography.fontWeight.strong',
  ]) {
    assert.ok(keys.has(required), `Missing required token "${required}"`);
  }
});

test('GitHub design language typography, radii, spacing, and flat hairline elevation tokens match specification', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const flattened = validateAndFlattenDtcg(doc);
  const byKey = new Map(flattened.map((t) => [t.key, t.value]));

  // Mona Sans & Mona Sans Mono font stacks
  assert.equal(byKey.get('typography.fontFamily.sans')[0], 'Mona Sans');
  assert.equal(byKey.get('typography.fontFamily.mono')[0], 'Mona Sans Mono');
  assert.ok(byKey.get('typography.fontFamily.mono').includes('JetBrains Mono'));
  assert.ok(byKey.get('typography.fontFamily.mono').includes('IBM Plex Mono'));

  // Font weights never heavier than 600
  for (const token of flattened.filter((t) => t.key.startsWith('typography.fontWeight.'))) {
    assert.ok(
      typeof token.value === 'number' && token.value >= 400 && token.value <= 600,
      `Expected fontWeight "${token.key}" to be between 400 and 600, got ${token.value}`
    );
  }

  // Radii scale
  assert.equal(byKey.get('radius.none'), '0px');
  assert.equal(byKey.get('radius.xs'), '4px');
  assert.equal(byKey.get('radius.md'), '6px');
  assert.equal(byKey.get('radius.lg'), '8px');
  assert.equal(byKey.get('radius.xl'), '12px');
  assert.equal(byKey.get('radius.xxl'), '24px');
  assert.equal(byKey.get('radius.full'), '9999px');

  // 8px-based spacing scale
  assert.equal(byKey.get('spacing.xxs'), '4px');
  assert.equal(byKey.get('spacing.xs'), '8px');
  assert.equal(byKey.get('spacing.sm'), '12px');
  assert.equal(byKey.get('spacing.md'), '16px');
  assert.equal(byKey.get('spacing.lg'), '24px');
  assert.equal(byKey.get('spacing.xl'), '32px');
  assert.equal(byKey.get('spacing.xxl'), '64px');
  assert.equal(byKey.get('spacing.section'), '96px');

  // Flat hairline elevation
  assert.equal(byKey.get('elevation.shadow.none'), 'none');
  assert.equal(byKey.get('elevation.borderWidth.hairline'), '1px');
  assert.equal(byKey.get('elevation.borderWidth.accentRule'), '2px');
});

test('Dark and Light theme semantic color pairs meet WCAG 2.2 AA contrast (>= 4.5:1)', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const flattened = validateAndFlattenDtcg(doc);
  const byKey = new Map(flattened.map((t) => [t.key, t.value]));
  const light = doc.$extensions['org.superhypersource.lightTheme'];

  const darkPairs = [
    ['dark text.primary on surface.void', byKey.get('color.text.primary'), byKey.get('color.surface.void')],
    ['dark text.onSurface on surface.card', byKey.get('color.text.onSurface'), byKey.get('color.surface.card')],
    ['dark text.secondary on surface.void', byKey.get('color.text.secondary'), byKey.get('color.surface.void')],
    ['dark text.secondary on surface.card', byKey.get('color.text.secondary'), byKey.get('color.surface.card')],
    ['dark text.secondary on surface.elevated', byKey.get('color.text.secondary'), byKey.get('color.surface.elevated')],
    ['dark text.muted on surface.void', byKey.get('color.text.muted'), byKey.get('color.surface.void')],
    ['dark text.muted on surface.card', byKey.get('color.text.muted'), byKey.get('color.surface.card')],
    ['dark text.muted on surface.elevated', byKey.get('color.text.muted'), byKey.get('color.surface.elevated')],
    ['dark text.dim on surface.elevated', byKey.get('color.text.dim'), byKey.get('color.surface.elevated')],
    ['dark accent.onPrimary on accent.primary', byKey.get('color.accent.onPrimary'), byKey.get('color.accent.primary')],
    ['dark accent.onPrimarySoft on accent.primarySoft', byKey.get('color.accent.onPrimarySoft'), byKey.get('color.accent.primarySoft')],
    ['dark accent.onSecondary on accent.secondary', byKey.get('color.accent.onSecondary'), byKey.get('color.accent.secondary')],
    ['dark accent.link on surface.void', byKey.get('color.accent.link'), byKey.get('color.surface.void')],
    ['dark accent.link on surface.card', byKey.get('color.accent.link'), byKey.get('color.surface.card')],
    ['dark status.onSuccess on status.success', byKey.get('color.status.onSuccess'), byKey.get('color.status.success')],
    ['dark status.onWarning on status.warning', byKey.get('color.status.onWarning'), byKey.get('color.status.warning')],
    ['dark status.onError on status.error', byKey.get('color.status.onError'), byKey.get('color.status.error')],
    ['dark status.onInfo on status.info', byKey.get('color.status.onInfo'), byKey.get('color.status.info')],
  ];

  const lightPairs = [
    ['light text.primary on surface.void', light['color.text.primary'], light['color.surface.void']],
    ['light text.onSurface on surface.card', light['color.text.onSurface'], light['color.surface.card']],
    ['light text.secondary on surface.void', light['color.text.secondary'], light['color.surface.void']],
    ['light text.secondary on surface.muted', light['color.text.secondary'], light['color.surface.muted']],
    ['light accent.onPrimary on accent.primary', light['color.accent.onPrimary'], light['color.accent.primary']],
    ['light accent.primary on surface.void', light['color.accent.primary'], light['color.surface.void']],
    ['light accent.onPrimarySoft on accent.primarySoft', light['color.accent.onPrimarySoft'], light['color.accent.primarySoft']],
    ['light accent.onSecondary on accent.secondary', light['color.accent.onSecondary'], light['color.accent.secondary']],
    ['light accent.link on surface.void', light['color.accent.link'], light['color.surface.void']],
    ['light accent.link on status.infoSoft', light['color.accent.link'], light['color.status.infoSoft']],
    ['light status.onSuccess on status.success', light['color.status.onSuccess'], light['color.status.success']],
    ['light status.onInfo on status.info', light['color.status.onInfo'], light['color.status.info']],
  ];

  for (const [label, fg, bg] of [...darkPairs, ...lightPairs]) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 4.5, `WCAG 2.2 AA failure for ${label} (${fg} on ${bg}): ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
});

test('compileArtifacts is deterministic and produces CSS, JSON, Tailwind preset, and per-repo aliases', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const first = compileArtifacts(doc);
  const second = compileArtifacts(doc);
  assert.deepEqual(first, second);

  // Dark default tokens
  assert.ok(first['tokens.css'].includes('--shs-color-surface-void: #000000;'));
  assert.ok(first['tokens.css'].includes('--shs-color-surface-void-rgb: 0 0 0;'));
  assert.ok(first['tokens.css'].includes('--shs-color-surface-card: #0f1511;'));
  assert.ok(first['tokens.css'].includes('--shs-color-accent-primary: #08872b;'));
  assert.ok(first['tokens.css'].includes("--shs-typography-font-family-sans: 'Mona Sans'"));
  assert.ok(first['tokens.css'].includes("--shs-typography-font-family-mono: 'Mona Sans Mono'"));

  // Light theme overrides
  assert.ok(first['tokens.css'].includes(':root[data-theme="light"]'));
  assert.ok(first['tokens.css'].includes('--shs-color-surface-void: #ffffff;'));
  assert.ok(first['tokens.css'].includes('--shs-color-surface-muted: #f2f5f3;'));
  assert.ok(first['tokens.css'].includes('--shs-color-accent-link: #0055d5;'));

  // Tailwind preset
  assert.ok(first['tailwind.preset.js'].includes('var(--shs-color-surface-void-rgb)'));
  assert.ok(first['tailwind.preset.js'].includes('var(--shs-elevation-shadow-none)'));
  assert.ok(!/#[0-9a-fA-F]{6}/.test(first['tailwind.preset.js']), 'Tailwind preset must not hardcode hex literals');
  assert.ok(!/fontWeight:\s*'700'/.test(first['tailwind.preset.js']), 'Mona Sans headings must never be heavier than 600');

  // Product accents (GitHub Green primary CTA across suite)
  assert.ok(first['aliases/repostitch.css'].includes('--shs-color-accent-primary: #08872b;'));
  assert.ok(first['aliases/hypergit.css'].includes('--shs-color-accent-primary: #08872b;'));
  assert.ok(first['aliases/super-cli.css'].includes('--shs-color-accent-primary: #08872b;'));
  assert.ok(first['aliases/devstack-box.css'].includes('--shs-color-accent-primary: #08872b;'));

  // Legacy alias mappings preserved for downstream repos
  assert.ok(first['aliases/repostitch.css'].includes('--color-background: var(--shs-color-surface-void);'));
  assert.ok(first['aliases/hypergit.css'].includes('--hg-bg-void: var(--shs-color-surface-void);'));
  assert.ok(first['aliases/super-cli.css'].includes('--bg-void: var(--shs-color-surface-void);'));
});

test('design/DESIGN.md preserves required getdesign.md attribution lines', () => {
  const content = fs.readFileSync(DESIGN_DOC_PATH, 'utf8');
  assert.ok(content.includes('analyzedBy: getdesign.md'));
  assert.ok(content.includes('license: "getdesign.md License — https://getdesign.md/license"'));
});

test('committed packages/tokens/dist artifacts match fresh compilation', () => {
  assert.doesNotThrow(() => runBuild({ check: true }));
});
