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
});

test('committed packages/tokens/dist artifacts match fresh compilation', () => {
  assert.doesNotThrow(() => runBuild({ check: true }));
});

function parseHexColor(color) {
  if (typeof color !== 'string') return null;
  const match = /^#([0-9a-fA-F]{6})$/.exec(color.trim());
  if (!match) return null;
  const value = Number.parseInt(match[1], 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function parseRgbaColor(color) {
  if (typeof color !== 'string') return null;
  const match = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*([0-9]*\.?[0-9]+)\s*\)$/i.exec(
    color.trim()
  );
  if (!match) return null;
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
    Number.parseFloat(match[4]),
  ];
}

function compositeOver(fgRgba, bgRgb) {
  const [r, g, b, alpha] = fgRgba;
  return [
    Math.round(r * alpha + bgRgb[0] * (1 - alpha)),
    Math.round(g * alpha + bgRgb[1] * (1 - alpha)),
    Math.round(b * alpha + bgRgb[2] * (1 - alpha)),
  ];
}

function resolveRgb(color, backdropRgb = null) {
  const hex = parseHexColor(color);
  if (hex) return hex;
  const rgba = parseRgbaColor(color);
  if (rgba && backdropRgb) {
    return compositeOver(rgba, backdropRgb);
  }
  throw new Error(`Unsupported color value for WCAG contrast calculation: "${color}"`);
}

function relativeLuminance([r, g, b]) {
  const linearize = (channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function contrastRatio(fgRgb, bgRgb) {
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

test('canonical surface, text, status, and product accent pairs meet WCAG AA contrast ratios', () => {
  const doc = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const surfaces = {
    void: resolveRgb(doc.color.surface.void.$value),
    base: resolveRgb(doc.color.surface.base.$value),
    muted: resolveRgb(doc.color.surface.muted.$value),
    card: resolveRgb(doc.color.surface.card.$value),
    elevated: resolveRgb(doc.color.surface.elevated.$value),
  };

  const assertContrast = (label, fgRgb, bgRgb, minRatio) => {
    const ratio = contrastRatio(fgRgb, bgRgb);
    assert.ok(
      ratio >= minRatio,
      `WCAG AA contrast failure for ${label}: got ${ratio.toFixed(2)}:1, expected >= ${minRatio.toFixed(1)}:1`
    );
  };

  // Normal text hierarchy on all opaque obsidian surfaces (>= 4.5:1)
  for (const textKey of ['primary', 'onSurface', 'secondary']) {
    const fg = resolveRgb(doc.color.text[textKey].$value);
    for (const [surfaceKey, bg] of Object.entries(surfaces)) {
      assertContrast(`color.text.${textKey} on color.surface.${surfaceKey}`, fg, bg, 4.5);
    }
  }

  // Muted metadata text on all opaque obsidian surfaces (>= 3.0:1 AA large text / UI)
  const mutedFg = resolveRgb(doc.color.text.muted.$value);
  for (const [surfaceKey, bg] of Object.entries(surfaces)) {
    assertContrast(`color.text.muted on color.surface.${surfaceKey}`, mutedFg, bg, 3.0);
  }

  // Semantic status colors on core surfaces and on-status foreground fills (>= 4.5:1)
  for (const statusKey of ['success', 'warning', 'error', 'info']) {
    const statusRgb = resolveRgb(doc.color.status[statusKey].$value);
    for (const surfaceKey of ['void', 'base', 'card']) {
      assertContrast(`color.status.${statusKey} on color.surface.${surfaceKey}`, statusRgb, surfaces[surfaceKey], 4.5);
    }
    const onKey = `on${statusKey[0].toUpperCase()}${statusKey.slice(1)}`;
    if (doc.color.status[onKey]) {
      const onRgb = resolveRgb(doc.color.status[onKey].$value);
      assertContrast(`color.status.${onKey} on color.status.${statusKey}`, onRgb, statusRgb, 4.5);
    }
  }

  // Default organization accent + all 4 product accent overrides
  const accentSets = {
    default: {
      primary: doc.color.accent.primary.$value,
      onPrimary: doc.color.accent.onPrimary.$value,
      primarySoft: doc.color.accent.primarySoft.$value,
      onPrimarySoft: doc.color.accent.onPrimarySoft.$value,
      secondary: doc.color.accent.secondary.$value,
      onSecondary: doc.color.accent.onSecondary.$value,
      secondarySoft: doc.color.accent.secondarySoft.$value,
      onSecondarySoft: doc.color.accent.onSecondarySoft.$value,
    },
  };
  for (const [productKey, productDef] of Object.entries(doc.$extensions['org.superhypersource.products'])) {
    accentSets[productKey] = productDef.accent;
  }

  for (const [name, accent] of Object.entries(accentSets)) {
    const primaryRgb = resolveRgb(accent.primary);
    const onPrimaryRgb = resolveRgb(accent.onPrimary);
    const secondaryRgb = resolveRgb(accent.secondary);
    const onSecondaryRgb = resolveRgb(accent.onSecondary);

    assertContrast(`${name}.accent.onPrimary on ${name}.accent.primary`, onPrimaryRgb, primaryRgb, 4.5);
    assertContrast(`${name}.accent.onSecondary on ${name}.accent.secondary`, onSecondaryRgb, secondaryRgb, 4.5);

    assertContrast(`${name}.accent.primary on color.surface.void`, primaryRgb, surfaces.void, 4.5);
    assertContrast(`${name}.accent.primary on color.surface.card`, primaryRgb, surfaces.card, 3.0);
    assertContrast(`${name}.accent.secondary on color.surface.void`, secondaryRgb, surfaces.void, 4.5);
    assertContrast(`${name}.accent.secondary on color.surface.card`, secondaryRgb, surfaces.card, 3.0);

    const primarySoftBg = resolveRgb(accent.primarySoft, surfaces.card);
    const onPrimarySoftFg = resolveRgb(accent.onPrimarySoft);
    assertContrast(`${name}.accent.onPrimarySoft on ${name}.accent.primarySoft`, onPrimarySoftFg, primarySoftBg, 4.5);

    const secondarySoftBg = resolveRgb(accent.secondarySoft, surfaces.card);
    const onSecondarySoftFg = resolveRgb(accent.onSecondarySoft);
    assertContrast(
      `${name}.accent.onSecondarySoft on ${name}.accent.secondarySoft`,
      onSecondarySoftFg,
      secondarySoftBg,
      4.5
    );
  }
});
