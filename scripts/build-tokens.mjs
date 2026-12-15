#!/usr/bin/env node
/**
 * Zero-dependency W3C DTCG design token validator and compiler for superhypersource.
 *
 * Reads:  design/tokens.dtcg.json
 * Writes: packages/tokens/dist/
 *   - tokens.css
 *   - tokens.dtcg.json
 *   - tailwind.preset.js
 *   - aliases/{repostitch,hypergit,super-cli,devstack-box}.css
 *   - static/{super-cli,devstack-box}.tokens.css
 *
 * Usage:
 *   node scripts/build-tokens.mjs          # generate all artifacts
 *   node scripts/build-tokens.mjs --check  # verify committed artifacts are up to date
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_PATH = path.join(REPO_ROOT, 'design', 'tokens.dtcg.json');
const ARIA_CONTRACT_PATH = path.join(REPO_ROOT, 'design', 'aria-widgets.contract.json');
const DIST_DIR = path.join(REPO_ROOT, 'packages', 'tokens', 'dist');

const VALID_DTCG_TYPES = new Set([
  'color',
  'dimension',
  'fontFamily',
  'fontWeight',
  'duration',
  'cubicBezier',
  'number',
  'shadow',
  'strokeStyle',
  'border',
  'transition',
  'gradient',
  'typography',
]);

const REQUIRED_GROUPS = [
  'color.surface',
  'color.text',
  'color.border',
  'color.accent',
  'color.status',
  'spacing',
  'radius',
  'typography.fontFamily',
  'typography.fontSize',
];

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toKebabCase(segment) {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function hexToRgbChannels(hex) {
  if (typeof hex !== 'string') return null;
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  const intVal = Number.parseInt(match[1], 16);
  const r = (intVal >> 16) & 255;
  const g = (intVal >> 8) & 255;
  const b = intVal & 255;
  return `${r} ${g} ${b}`;
}

function getByPath(root, dotPath) {
  let current = root;
  for (const part of dotPath.split('.')) {
    if (!isPlainObject(current) || !(part in current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

export function validateAndFlattenDtcg(doc) {
  if (!isPlainObject(doc)) {
    throw new Error('DTCG document must be a JSON object.');
  }

  for (const groupPath of REQUIRED_GROUPS) {
    const group = getByPath(doc, groupPath);
    if (!isPlainObject(group)) {
      throw new Error(`Missing required DTCG semantic group: "${groupPath}"`);
    }
  }

  const tokens = new Map();

  function walk(node, pathParts, inheritedType) {
    const currentType = typeof node.$type === 'string' ? node.$type : inheritedType;

    if ('$value' in node) {
      if (!currentType) {
        throw new Error(`Token "${pathParts.join('.')}" is missing a $type (explicit or inherited).`);
      }
      if (!VALID_DTCG_TYPES.has(currentType)) {
        throw new Error(`Token "${pathParts.join('.')}" has invalid DTCG $type "${currentType}".`);
      }
      tokens.set(pathParts.join('.'), {
        path: pathParts,
        key: pathParts.join('.'),
        cssName: `--shs-${pathParts.map(toKebabCase).join('-')}`,
        type: currentType,
        rawValue: node.$value,
        description: typeof node.$description === 'string' ? node.$description : '',
      });
      return;
    }

    const keys = Object.keys(node).sort();
    for (const key of keys) {
      if (key.startsWith('$')) continue;
      const child = node[key];
      if (!isPlainObject(child)) {
        throw new Error(`Unexpected non-object node at "${[...pathParts, key].join('.')}".`);
      }
      walk(child, [...pathParts, key], currentType);
    }
  }

  walk(doc, [], undefined);

  // Resolve DTCG alias references like "{color.accent.primary}"
  function resolveValue(tokenKey, stack = new Set()) {
    const entry = tokens.get(tokenKey);
    if (!entry) {
      throw new Error(`Unresolved DTCG token reference: "{${tokenKey}}"`);
    }
    if (stack.has(tokenKey)) {
      throw new Error(`Circular DTCG token reference detected at "${tokenKey}"`);
    }
    if (typeof entry.rawValue === 'string') {
      const refMatch = /^\{([a-zA-Z0-9._-]+)\}$/.exec(entry.rawValue.trim());
      if (refMatch) {
        const nextStack = new Set(stack);
        nextStack.add(tokenKey);
        return resolveValue(refMatch[1], nextStack);
      }
    }
    return entry.rawValue;
  }

  const resolved = [];
  for (const key of [...tokens.keys()].sort()) {
    const entry = tokens.get(key);
    const value = resolveValue(key);
    const refMatch =
      typeof entry.rawValue === 'string'
        ? /^\{([a-zA-Z0-9._-]+)\}$/.exec(entry.rawValue.trim())
        : null;
    resolved.push({
      ...entry,
      value,
      refTarget: refMatch ? refMatch[1] : null,
    });
  }

  return resolved;
}

function formatCssValue(token) {
  if (token.refTarget) {
    const targetCss = `--shs-${token.refTarget.split('.').map(toKebabCase).join('-')}`;
    return `var(${targetCss})`;
  }
  if (token.type === 'fontFamily' && Array.isArray(token.value)) {
    return token.value
      .map((name) => (/\s/.test(name) && !name.startsWith('"') && !name.startsWith("'") ? `'${name}'` : name))
      .join(', ');
  }
  if (token.type === 'cubicBezier' && Array.isArray(token.value)) {
    return `cubic-bezier(${token.value.join(', ')})`;
  }
  return String(token.value);
}

function generateBaseTokensCss(tokens) {
  const lines = [
    '/* Generated by @superhypersource/tokens from .github/design/tokens.dtcg.json — DO NOT EDIT DIRECTLY */',
    '/* Source design specification: CC-BY-SA 4.0 | Generated CSS artifact: MIT */',
    ':root {',
  ];

  for (const token of tokens) {
    const cssVal = formatCssValue(token);
    lines.push(`  ${token.cssName}: ${cssVal};`);
    if (token.type === 'color') {
      const rgb = hexToRgbChannels(token.value);
      if (rgb) {
        lines.push(`  ${token.cssName}-rgb: ${rgb};`);
      }
    }
  }

  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

function generateProductAccentBlock(productKey, productDef) {
  const accent = productDef.accent || {};
  const lines = [
    `/* Product accent override: ${productDef.name} (${productKey}) */`,
    ':root {',
  ];
  for (const key of Object.keys(accent).sort()) {
    const value = accent[key];
    const cssVar = `--shs-color-accent-${toKebabCase(key)}`;
    lines.push(`  ${cssVar}: ${value};`);
    const rgb = hexToRgbChannels(value);
    if (rgb) {
      lines.push(`  ${cssVar}-rgb: ${rgb};`);
    }
  }
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

function generateRepostitchAliasCss(productDef) {
  return [
    '/* Generated by @superhypersource/tokens — RepoStitch accent override & legacy --color-* alias layer (MIT) */',
    generateProductAccentBlock('repostitch', productDef).trimEnd(),
    '',
    '/* Backward-compatible RepoStitch CSS custom property aliases */',
    ':root {',
    '  --color-background: var(--shs-color-surface-void);',
    '  --color-onBackground: var(--shs-color-text-primary);',
    '  --color-surface: var(--shs-color-surface-card);',
    '  --color-onSurface: var(--shs-color-text-on-surface);',
    '  --color-surfaceElevated: var(--shs-color-surface-elevated);',
    '  --color-onSurfaceElevated: var(--shs-color-text-primary);',
    '  --color-surfaceMuted: var(--shs-color-surface-muted);',
    '  --color-onSurfaceMuted: var(--shs-color-text-secondary);',
    '  --color-primary: var(--shs-color-accent-primary);',
    '  --color-onPrimary: var(--shs-color-accent-on-primary);',
    '  --color-primarySoft: var(--shs-color-accent-primary-soft);',
    '  --color-onPrimarySoft: var(--shs-color-accent-on-primary-soft);',
    '  --color-secondary: var(--shs-color-accent-secondary);',
    '  --color-onSecondary: var(--shs-color-accent-on-secondary);',
    '  --color-secondarySoft: var(--shs-color-accent-secondary-soft);',
    '  --color-onSecondarySoft: var(--shs-color-accent-on-secondary-soft);',
    '  --color-electricViolet: var(--shs-color-accent-primary);',
    '  --color-cyanGlow: var(--shs-color-accent-secondary);',
    '  --color-outline: var(--shs-color-border-default);',
    '  --color-outlineStrong: var(--shs-color-border-strong);',
    '  --color-success: var(--shs-color-status-success);',
    '  --color-onSuccess: var(--shs-color-status-on-success);',
    '  --color-warning: var(--shs-color-status-warning);',
    '  --color-onWarning: var(--shs-color-status-on-warning);',
    '  --color-error: var(--shs-color-status-error);',
    '  --color-onError: var(--shs-color-status-on-error);',
    '  --on-surface-muted: var(--shs-color-text-secondary);',
    '',
    '  --radius-sm: var(--shs-radius-sm);',
    '  --radius-DEFAULT: var(--shs-radius-default);',
    '  --radius-md: var(--shs-radius-md);',
    '  --radius-lg: var(--shs-radius-lg);',
    '  --radius-xl: var(--shs-radius-xl);',
    '  --radius-full: var(--shs-radius-full);',
    '',
    '  --spacing-gutterXs: var(--shs-spacing-xs);',
    '  --spacing-gutterSm: var(--shs-spacing-sm);',
    '  --spacing-gutterMd: var(--shs-spacing-md);',
    '  --spacing-gutterLg: var(--shs-spacing-lg);',
    '  --spacing-gutterXl: var(--shs-spacing-xl);',
    '  --spacing-section: var(--shs-spacing-section);',
    '  --spacing-pageMargin: var(--shs-spacing-page-margin);',
    '',
    '  --font-display: var(--shs-typography-font-family-sans);',
    '  --font-headline: var(--shs-typography-font-family-sans);',
    '  --font-title: var(--shs-typography-font-family-sans);',
    '  --font-body: var(--shs-typography-font-family-sans);',
    '  --font-label: var(--shs-typography-font-family-sans);',
    '  --font-mono: var(--shs-typography-font-family-mono);',
    '}',
    '',
  ].join('\n');
}

function generateHypergitAliasCss(productDef) {
  return [
    '/* Generated by @superhypersource/tokens — HyperGit accent override & legacy --hg-* alias layer (MIT) */',
    generateProductAccentBlock('hypergit', productDef).trimEnd(),
    '',
    '/* Backward-compatible HyperGit --hg-* CSS custom property aliases */',
    ':root {',
    '  --hg-bg-void: var(--shs-color-surface-void);',
    '  --hg-bg-base: var(--shs-color-surface-base);',
    '  --hg-bg-elevated: var(--shs-color-surface-card);',
    '  --hg-bg-interactive: var(--shs-color-surface-elevated);',
    '  --hg-bg-overlay: var(--shs-color-surface-overlay);',
    '  --hg-bg-glass: var(--shs-color-surface-glass);',
    '',
    '  --hg-border-subtle: var(--shs-color-border-subtle);',
    '  --hg-border-default: var(--shs-color-border-strong);',
    '  --hg-border-focus: var(--shs-color-accent-focus);',
    '',
    '  --hg-glow-cyan: 0 0 14px rgb(var(--shs-color-accent-primary-rgb) / 0.25);',
    '  --hg-glow-violet: 0 0 12px rgb(var(--shs-color-accent-secondary-rgb) / 0.22);',
    '  --hg-glow-emerald: 0 0 10px rgb(var(--shs-color-status-success-rgb) / 0.22);',
    '',
    '  --hg-text-primary: var(--shs-color-text-primary);',
    '  --hg-text-secondary: var(--shs-color-text-secondary);',
    '  --hg-text-muted: var(--shs-color-text-muted);',
    '  --hg-text-dim: var(--shs-color-text-dim);',
    '',
    '  --hg-cyan: var(--shs-color-accent-primary);',
    '  --hg-cyan-soft: var(--shs-color-accent-primary-soft);',
    '  --hg-emerald: var(--shs-color-status-success);',
    '  --hg-emerald-soft: var(--shs-color-status-success-soft);',
    '  --hg-rose: var(--shs-color-status-error);',
    '  --hg-rose-soft: var(--shs-color-status-error-soft);',
    '  --hg-amber: var(--shs-color-status-warning);',
    '  --hg-amber-soft: var(--shs-color-status-warning-soft);',
    '  --hg-violet: var(--shs-color-accent-secondary);',
    '  --hg-violet-soft: var(--shs-color-accent-secondary-soft);',
    '',
    '  --hg-font-sans: var(--shs-typography-font-family-sans);',
    '  --hg-font-mono: var(--shs-typography-font-family-mono);',
    '',
    '  --hg-radius-xs: var(--shs-radius-xs);',
    '  --hg-radius-sm: var(--shs-radius-sm);',
    '  --hg-radius-md: var(--shs-radius-default);',
    '  --hg-radius-lg: var(--shs-radius-md);',
    '}',
    '',
  ].join('\n');
}

function generateSuperCliAliasCss(productDef) {
  return [
    '/* Generated by @superhypersource/tokens — Super CLI accent override & legacy --bg-* alias layer (MIT) */',
    generateProductAccentBlock('super-cli', productDef).trimEnd(),
    '',
    '/* Backward-compatible Super CLI CSS custom property aliases */',
    ':root {',
    '  --bg-void: var(--shs-color-surface-void);',
    '  --bg-card: var(--shs-color-surface-card);',
    '  --bg-elevated: var(--shs-color-surface-elevated);',
    '  --border: var(--shs-color-border-default);',
    '  --emerald: var(--shs-color-accent-primary);',
    '  --emerald-soft: var(--shs-color-accent-primary-soft);',
    '  --cyan: var(--shs-color-accent-secondary);',
    '  --cyan-soft: var(--shs-color-accent-secondary-soft);',
    '  --amber: var(--shs-color-status-warning);',
    '  --amber-soft: var(--shs-color-status-warning-soft);',
    '  --rose: var(--shs-color-status-error);',
    '  --rose-soft: var(--shs-color-status-error-soft);',
    '  --text: var(--shs-color-text-primary);',
    '  --text-secondary: var(--shs-color-text-secondary);',
    '  --text-muted: var(--shs-color-text-muted);',
    '  --font-sans: var(--shs-typography-font-family-sans);',
    '  --font-mono: var(--shs-typography-font-family-mono);',
    '}',
    '',
  ].join('\n');
}

function generateDevstackBoxAliasCss(productDef) {
  return [
    '/* Generated by @superhypersource/tokens — DevStack Box accent override & obsidian surface layer (MIT) */',
    generateProductAccentBlock('devstack-box', productDef).trimEnd(),
    '',
    '/* Shared obsidian surface & typography helpers for DevStack Box static HTML */',
    'html, body {',
    '  background-color: var(--shs-color-surface-void);',
    '  color: var(--shs-color-text-primary);',
    '  font-family: var(--shs-typography-font-family-sans);',
    '}',
    '',
    'code, pre, .font-mono {',
    '  font-family: var(--shs-typography-font-family-mono);',
    '}',
    '',
    '.shs-surface-void {',
    '  background-color: var(--shs-color-surface-void);',
    '}',
    '',
    '.shs-surface-base {',
    '  background-color: var(--shs-color-surface-base);',
    '}',
    '',
    '.shs-surface-card {',
    '  background-color: var(--shs-color-surface-card);',
    '}',
    '',
    '.shs-surface-elevated {',
    '  background-color: var(--shs-color-surface-elevated);',
    '}',
    '',
    '.shs-surface-glass {',
    '  background-color: var(--shs-color-surface-glass);',
    '  backdrop-filter: blur(12px);',
    '  -webkit-backdrop-filter: blur(12px);',
    '}',
    '',
    '.shs-border {',
    '  border-color: var(--shs-color-border-default);',
    '}',
    '',
    '.shs-border-strong {',
    '  border-color: var(--shs-color-border-strong);',
    '}',
    '',
    '.shs-text-primary {',
    '  color: var(--shs-color-text-primary);',
    '}',
    '',
    '.shs-text-secondary {',
    '  color: var(--shs-color-text-secondary);',
    '}',
    '',
    '.shs-text-muted {',
    '  color: var(--shs-color-text-muted);',
    '}',
    '',
    '.shs-accent {',
    '  color: var(--shs-color-accent-primary);',
    '}',
    '',
    '.shs-btn-accent {',
    '  background-color: var(--shs-color-accent-primary);',
    '  color: var(--shs-color-accent-on-primary);',
    '}',
    '',
    '.shs-btn-accent:hover {',
    '  filter: brightness(1.08);',
    '}',
    '',
    '.shs-btn-success {',
    '  background-color: var(--shs-color-status-success);',
    '  color: var(--shs-color-status-on-success);',
    '}',
    '',
    '.shs-btn-success:hover {',
    '  filter: brightness(1.08);',
    '}',
    '',
    '.shs-input {',
    '  background-color: var(--shs-color-surface-muted);',
    '  border-color: var(--shs-color-border-strong);',
    '  color: var(--shs-color-text-primary);',
    '}',
    '',
    '.shs-input:focus {',
    '  border-color: var(--shs-color-accent-focus);',
    '  outline: none;',
    '}',
    '',
  ].join('\n');
}

function generateTailwindPresetJs() {
  return `// Generated by @superhypersource/tokens from .github/design/tokens.dtcg.json — DO NOT EDIT DIRECTLY
// License: MIT

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        background: 'rgb(var(--shs-color-surface-void-rgb) / <alpha-value>)',
        'on-background': 'rgb(var(--shs-color-text-primary-rgb) / <alpha-value>)',
        surface: 'rgb(var(--shs-color-surface-card-rgb) / <alpha-value>)',
        'on-surface': 'rgb(var(--shs-color-text-on-surface-rgb) / <alpha-value>)',
        'surface-elevated': 'rgb(var(--shs-color-surface-elevated-rgb) / <alpha-value>)',
        'on-surface-elevated': 'rgb(var(--shs-color-text-primary-rgb) / <alpha-value>)',
        'surface-muted': 'rgb(var(--shs-color-surface-muted-rgb) / <alpha-value>)',
        'on-surface-muted': 'rgb(var(--shs-color-text-secondary-rgb) / <alpha-value>)',
        primary: 'rgb(var(--shs-color-accent-primary-rgb) / <alpha-value>)',
        'on-primary': 'rgb(var(--shs-color-accent-on-primary-rgb) / <alpha-value>)',
        'primary-soft': 'rgb(var(--shs-color-accent-primary-soft-rgb) / <alpha-value>)',
        'on-primary-soft': 'rgb(var(--shs-color-accent-on-primary-soft-rgb) / <alpha-value>)',
        secondary: 'rgb(var(--shs-color-accent-secondary-rgb) / <alpha-value>)',
        'on-secondary': 'rgb(var(--shs-color-accent-on-secondary-rgb) / <alpha-value>)',
        'secondary-soft': 'rgb(var(--shs-color-accent-secondary-soft-rgb) / <alpha-value>)',
        'on-secondary-soft': 'rgb(var(--shs-color-accent-on-secondary-soft-rgb) / <alpha-value>)',
        'electric-violet': 'rgb(var(--shs-color-accent-primary-rgb) / <alpha-value>)',
        'cyan-glow': 'rgb(var(--shs-color-accent-secondary-rgb) / <alpha-value>)',
        outline: 'rgb(var(--shs-color-border-default-rgb) / <alpha-value>)',
        'outline-strong': 'rgb(var(--shs-color-border-strong-rgb) / <alpha-value>)',
        success: 'rgb(var(--shs-color-status-success-rgb) / <alpha-value>)',
        'on-success': 'rgb(var(--shs-color-status-on-success-rgb) / <alpha-value>)',
        warning: 'rgb(var(--shs-color-status-warning-rgb) / <alpha-value>)',
        'on-warning': 'rgb(var(--shs-color-status-on-warning-rgb) / <alpha-value>)',
        error: 'rgb(var(--shs-color-status-error-rgb) / <alpha-value>)',
        'on-error': 'rgb(var(--shs-color-status-on-error-rgb) / <alpha-value>)',
      },
      borderRadius: {
        sm: 'var(--shs-radius-sm)',
        DEFAULT: 'var(--shs-radius-default)',
        md: 'var(--shs-radius-md)',
        lg: 'var(--shs-radius-lg)',
        xl: 'var(--shs-radius-xl)',
        full: 'var(--shs-radius-full)',
      },
      spacing: {
        'gutter-xs': 'var(--shs-spacing-xs)',
        'gutter-sm': 'var(--shs-spacing-sm)',
        'gutter-md': 'var(--shs-spacing-md)',
        'gutter-lg': 'var(--shs-spacing-lg)',
        'gutter-xl': 'var(--shs-spacing-xl)',
        section: 'var(--shs-spacing-section)',
        'page-margin': 'var(--shs-spacing-page-margin)',
      },
      fontFamily: {
        sans: ['var(--shs-typography-font-family-sans)'],
        display: ['var(--shs-typography-font-family-sans)'],
        headline: ['var(--shs-typography-font-family-sans)'],
        title: ['var(--shs-typography-font-family-sans)'],
        body: ['var(--shs-typography-font-family-sans)'],
        label: ['var(--shs-typography-font-family-sans)'],
        mono: ['var(--shs-typography-font-family-mono)'],
      },
      fontSize: {
        'display-lg': ['56px', { lineHeight: '64px', letterSpacing: '-1.5px', fontWeight: '700' }],
        'display-lg-mobile': ['32px', { lineHeight: '38px', letterSpacing: '-0.75px', fontWeight: '700' }],
        'headline-lg': ['36px', { lineHeight: '44px', letterSpacing: '-0.75px', fontWeight: '700' }],
        'headline-lg-mobile': ['28px', { lineHeight: '34px', letterSpacing: '-0.5px', fontWeight: '700' }],
        'headline-md': ['24px', { lineHeight: '32px', letterSpacing: '-0.4px', fontWeight: '600' }],
        'title-md': ['18px', { lineHeight: '26px', letterSpacing: '-0.2px', fontWeight: '600' }],
        'body-lg': ['18px', { lineHeight: '28px', letterSpacing: '0px', fontWeight: '400' }],
        'body-md': ['15px', { lineHeight: '24px', letterSpacing: '0px', fontWeight: '400' }],
        'label-lg': ['14px', { lineHeight: '20px', letterSpacing: '0px', fontWeight: '600' }],
        'label-md': ['13px', { lineHeight: '18px', letterSpacing: '0px', fontWeight: '500' }],
        'mono-md': ['13px', { lineHeight: '18px', letterSpacing: '-0.1px', fontWeight: '500' }],
        'mono-sm': ['12px', { lineHeight: '16px', letterSpacing: '0px', fontWeight: '500' }],
      },
      transitionDuration: {
        'state-change': 'var(--shs-motion-duration-state-change)',
        'surface-enter': 'var(--shs-motion-duration-surface-enter)',
        'surface-exit': 'var(--shs-motion-duration-surface-exit)',
      },
      transitionDelay: {
        'state-change': '0ms',
        'surface-enter': '0ms',
        'surface-exit': '0ms',
      },
      transitionTimingFunction: {
        'state-change': 'var(--shs-motion-easing-state-change)',
        'surface-enter': 'var(--shs-motion-easing-surface-enter)',
        'surface-exit': 'var(--shs-motion-easing-surface-exit)',
      },
    },
  },
};
`;
}

export function validateAriaContract(contract) {
  if (!isPlainObject(contract)) {
    throw new Error('ARIA widget contract must be a JSON object.');
  }
  if (!isPlainObject(contract.widgets)) {
    throw new Error('ARIA widget contract must define a "widgets" object.');
  }
  for (const widgetName of ['tabs', 'toggleButton', 'liveRegion']) {
    if (!isPlainObject(contract.widgets[widgetName])) {
      throw new Error(`ARIA widget contract is missing required widget "${widgetName}".`);
    }
  }
  const horizontalKeys = contract.widgets.tabs.keyboard?.horizontal;
  if (!Array.isArray(horizontalKeys)) {
    throw new Error('ARIA tabs contract must define horizontal keyboard navigation keys.');
  }
  for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
    if (!horizontalKeys.includes(key)) {
      throw new Error(`ARIA tabs contract is missing required key "${key}".`);
    }
  }
  return contract;
}

function generateAriaWidgetsJs(contract) {
  const version = typeof contract.version === 'string' ? contract.version : '1.0.0';
  return `/* Generated by @superhypersource/tokens from .github/design/aria-widgets.contract.json — DO NOT EDIT DIRECTLY */
/* License: MIT */
(function initShsAriaWidgets(globalScope) {
  'use strict';

  var boundTablists = typeof WeakMap === 'function' ? new WeakMap() : null;

  function getTabs(tablist) {
    if (!tablist || typeof tablist.querySelectorAll !== 'function') return [];
    return Array.prototype.slice.call(tablist.querySelectorAll('[role="tab"]'));
  }

  function isDisabled(el) {
    return Boolean(el && (el.disabled || el.getAttribute('aria-disabled') === 'true'));
  }

  function selectTab(tablist, activeTab, options) {
    var opts = options || {};
    var tabs = getTabs(tablist);
    if (!tabs.length) return;

    var target = activeTab || tabs.find(function (t) { return t.getAttribute('aria-selected') === 'true'; }) || tabs[0];

    for (var i = 0; i < tabs.length; i += 1) {
      var tab = tabs[i];
      var selected = tab === target;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.setAttribute('tabindex', selected ? '0' : '-1');

      if (opts.managePanels) {
        var panelId = tab.getAttribute('aria-controls');
        var panel = panelId && typeof document !== 'undefined' ? document.getElementById(panelId) : null;
        if (panel) {
          panel.setAttribute('role', 'tabpanel');
          if (tab.id) panel.setAttribute('aria-labelledby', tab.id);
          if (opts.hiddenClass) {
            panel.classList.toggle(opts.hiddenClass, !selected);
          } else {
            panel.hidden = !selected;
          }
        }
      }
    }

    if (target && opts.sharedPanelId && typeof document !== 'undefined') {
      var sharedPanel = document.getElementById(opts.sharedPanelId);
      if (sharedPanel) {
        sharedPanel.setAttribute('role', 'tabpanel');
        if (target.id) sharedPanel.setAttribute('aria-labelledby', target.id);
      }
    }

    if (target && opts.focus && typeof target.focus === 'function') {
      target.focus();
    }
  }

  function initTabs(tablist, options) {
    if (!tablist) return null;
    var opts = options || {};
    tablist.setAttribute('role', 'tablist');
    var orientation = opts.orientation === 'vertical' ? 'vertical' : 'horizontal';
    if (orientation === 'vertical') {
      tablist.setAttribute('aria-orientation', 'vertical');
    }

    var state = boundTablists ? boundTablists.get(tablist) : tablist.__shsAriaTabsState;
    if (state) {
      state.opts = opts;
      selectTab(tablist, opts.activeTab || null, opts);
      return state.controller;
    }

    var entry = { opts: opts, controller: null };

    function handleKeyDown(event) {
      var currentOpts = entry.opts || {};
      var tabs = getTabs(tablist);
      if (!tabs.length) return;

      var enabledTabs = tabs.filter(function (t) { return !isDisabled(t); });
      if (!enabledTabs.length) return;

      var activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      var currentIndex = enabledTabs.indexOf(event.target);
      if (currentIndex === -1 && activeEl) {
        currentIndex = enabledTabs.indexOf(activeEl);
      }
      if (currentIndex === -1) return;

      var prevKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
      var nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
      var nextIndex = -1;

      if (event.key === nextKey) {
        nextIndex = (currentIndex + 1) % enabledTabs.length;
      } else if (event.key === prevKey) {
        nextIndex = (currentIndex - 1 + enabledTabs.length) % enabledTabs.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = enabledTabs.length - 1;
      } else {
        return;
      }

      event.preventDefault();
      var nextTab = enabledTabs[nextIndex];
      selectTab(tablist, nextTab, Object.assign({}, currentOpts, { focus: true }));
      if (typeof currentOpts.onSelect === 'function') {
        currentOpts.onSelect(nextTab, nextIndex);
      } else if (typeof nextTab.click === 'function') {
        nextTab.click();
      }
    }

    tablist.addEventListener('keydown', handleKeyDown);

    var controller = {
      sync: function sync(activeTab) {
        selectTab(tablist, activeTab || null, entry.opts);
      },
      selectTab: function activate(tab, extraOpts) {
        selectTab(tablist, tab, Object.assign({}, entry.opts, extraOpts || {}));
      },
      destroy: function destroy() {
        tablist.removeEventListener('keydown', handleKeyDown);
        if (boundTablists) {
          boundTablists.delete(tablist);
        } else {
          delete tablist.__shsAriaTabsState;
        }
      },
    };

    entry.controller = controller;
    if (boundTablists) {
      boundTablists.set(tablist, entry);
    } else {
      tablist.__shsAriaTabsState = entry;
    }

    selectTab(tablist, opts.activeTab || null, opts);
    return controller;
  }

  function setTogglePressed(button, pressed) {
    if (!button) return;
    button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
  }

  function initToggleButton(button, options) {
    if (!button) return null;
    var opts = options || {};
    var initial = typeof opts.pressed === 'boolean'
      ? opts.pressed
      : button.getAttribute('aria-pressed') === 'true';
    setTogglePressed(button, initial);
    return {
      setPressed: function setPressed(next) {
        setTogglePressed(button, next);
      },
    };
  }

  function initLiveRegion(element, options) {
    if (!element) return null;
    var opts = options || {};
    var politeness = opts.politeness || 'polite';
    var atomic = opts.atomic === undefined ? true : Boolean(opts.atomic);
    element.setAttribute('role', 'status');
    element.setAttribute('aria-live', politeness);
    element.setAttribute('aria-atomic', atomic ? 'true' : 'false');
    return {
      announce: function announce(message) {
        element.textContent = message == null ? '' : String(message);
      },
    };
  }

  function announceStatus(element, message, options) {
    if (!element) return;
    initLiveRegion(element, options);
    element.textContent = message == null ? '' : String(message);
  }

  globalScope.SHS_ARIA = {
    version: '${version}',
    initTabs: initTabs,
    selectTab: selectTab,
    initToggleButton: initToggleButton,
    setTogglePressed: setTogglePressed,
    initLiveRegion: initLiveRegion,
    announceStatus: announceStatus,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
`;
}

export function compileAriaWidgets(contract) {
  const validated = validateAriaContract(contract);
  return {
    'aria-widgets.contract.json': `${JSON.stringify(validated, null, 2)}\n`,
    'aria-widgets.js': generateAriaWidgetsJs(validated),
  };
}

export function compileArtifacts(doc, ariaContract = null) {
  const tokens = validateAndFlattenDtcg(doc);
  const products = doc.$extensions?.['org.superhypersource.products'] || {};

  const requiredProducts = ['repostitch', 'hypergit', 'super-cli', 'devstack-box'];
  for (const product of requiredProducts) {
    if (!products[product]?.accent?.primary) {
      throw new Error(`Missing product accent configuration for "${product}" in $extensions.`);
    }
  }

  const baseCss = generateBaseTokensCss(tokens);
  const dtcgJson = `${JSON.stringify(doc, null, 2)}\n`;
  const tailwindPreset = generateTailwindPresetJs();

  const repostitchAlias = generateRepostitchAliasCss(products.repostitch);
  const hypergitAlias = generateHypergitAliasCss(products.hypergit);
  const superCliAlias = generateSuperCliAliasCss(products['super-cli']);
  const devstackBoxAlias = generateDevstackBoxAliasCss(products['devstack-box']);

  const artifacts = {
    'tokens.css': baseCss,
    'tokens.dtcg.json': dtcgJson,
    'tailwind.preset.js': tailwindPreset,
    'aliases/repostitch.css': repostitchAlias,
    'aliases/hypergit.css': hypergitAlias,
    'aliases/super-cli.css': superCliAlias,
    'aliases/devstack-box.css': devstackBoxAlias,
    'static/super-cli.tokens.css': `${baseCss}\n${superCliAlias}`,
    'static/devstack-box.tokens.css': `${baseCss}\n${devstackBoxAlias}`,
  };

  if (ariaContract) {
    Object.assign(artifacts, compileAriaWidgets(ariaContract));
  }

  return artifacts;
}

export function runBuild({
  check = false,
  sourcePath = SOURCE_PATH,
  ariaContractPath = ARIA_CONTRACT_PATH,
  distDir = DIST_DIR,
} = {}) {
  const raw = fs.readFileSync(sourcePath, 'utf8');
  const doc = JSON.parse(raw);
  const ariaContract = fs.existsSync(ariaContractPath)
    ? JSON.parse(fs.readFileSync(ariaContractPath, 'utf8'))
    : null;
  const artifacts = compileArtifacts(doc, ariaContract);

  const staleFiles = [];
  for (const [relPath, content] of Object.entries(artifacts).sort(([a], [b]) => a.localeCompare(b))) {
    const targetPath = path.join(distDir, relPath);
    if (check) {
      const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : null;
      if (existing !== content) {
        staleFiles.push(relPath);
      }
    } else {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, content, 'utf8');
    }
  }

  if (check && staleFiles.length > 0) {
    throw new Error(
      `Generated token artifacts are out of date: ${staleFiles.join(', ')}. Run "node scripts/build-tokens.mjs".`
    );
  }

  return artifacts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  try {
    const artifacts = runBuild({ check });
    const count = Object.keys(artifacts).length;
    console.log(
      check
        ? `[build-tokens] OK — ${count} generated artifacts match design/tokens.dtcg.json.`
        : `[build-tokens] Generated ${count} artifacts in packages/tokens/dist/.`
    );
  } catch (error) {
    console.error(`[build-tokens] Error: ${error.message}`);
    process.exit(1);
  }
}
