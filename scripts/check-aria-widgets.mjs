#!/usr/bin/env node
/**
 * Zero-dependency ARIA widget contract and vanilla helper drift checker.
 *
 * Usage:
 *   node scripts/check-aria-widgets.mjs --check
 *   node scripts/check-aria-widgets.mjs --check --target ../super-cli/design/aria-widgets.js
 *   node scripts/check-aria-widgets.mjs --check --target ../devstack-box/design/aria-widgets.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileAriaWidgets, validateAriaContract } from './build-tokens.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONTRACT_PATH = path.join(REPO_ROOT, 'design', 'aria-widgets.contract.json');
const DIST_DIR = path.join(REPO_ROOT, 'packages', 'tokens', 'dist');

export function checkAriaWidgets({
  contractPath = CONTRACT_PATH,
  distDir = DIST_DIR,
  targets = [],
} = {}) {
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  validateAriaContract(contract);

  const generated = compileAriaWidgets(contract);
  const drifts = [];

  for (const [relPath, expectedContent] of Object.entries(generated)) {
    const distPath = path.join(distDir, relPath);
    const actual = fs.existsSync(distPath) ? fs.readFileSync(distPath, 'utf8') : null;
    if (actual !== expectedContent) {
      drifts.push(`packages/tokens/dist/${relPath} is out of date`);
    }
  }

  const expectedHelper = generated['aria-widgets.js'];
  for (const target of targets) {
    const resolvedTarget = path.resolve(target);
    if (!fs.existsSync(resolvedTarget)) {
      drifts.push(`Target file does not exist: ${target}`);
      continue;
    }
    const content = fs.readFileSync(resolvedTarget, 'utf8');
    if (resolvedTarget.endsWith('.html')) {
      const beginMarker = '// BEGIN SYNCED aria-widgets.js';
      const endMarker = '// END SYNCED aria-widgets.js';
      const startIdx = content.indexOf(beginMarker);
      const endIdx = content.indexOf(endMarker);
      if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
        drifts.push(`HTML target missing sync markers (${beginMarker} / ${endMarker}): ${target}`);
      } else {
        const embedded = content
          .slice(startIdx + beginMarker.length, endIdx)
          .trim();
        if (embedded !== expectedHelper.trim()) {
          drifts.push(`Embedded aria-widgets.js drifted in ${target}`);
        }
      }
    } else if (content !== expectedHelper) {
      drifts.push(`Synced aria-widgets.js drifted in ${target}`);
    }
  }

  if (drifts.length > 0) {
    throw new Error(
      `ARIA widget drift detected:\n  - ${drifts.join('\n  - ')}\nRun "node scripts/build-tokens.mjs" and resync downstream targets.`
    );
  }

  return {
    ok: true,
    checkedArtifacts: Object.keys(generated),
    checkedTargets: targets,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const targets = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--target' && args[i + 1]) {
      targets.push(args[i + 1]);
      i += 1;
    }
  }

  try {
    const result = checkAriaWidgets({ targets });
    console.log(
      `[check-aria-widgets] OK — verified ${result.checkedArtifacts.length} dist artifact(s)` +
        (result.checkedTargets.length > 0 ? ` and ${result.checkedTargets.length} target(s).` : '.')
    );
  } catch (error) {
    console.error(`[check-aria-widgets] Error: ${error.message}`);
    process.exit(1);
  }
}
