import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkTokenDrift, parseMappings } from './check-token-drift.mjs';

test('parseMappings parses valid newline-separated mappings and rejects invalid paths', () => {
  const parsed = parseMappings('tokens.css:design/tokens/tokens.css\n# comment\naliases/hypergit.css:design/tokens/hypergit.css');
  assert.deepEqual(parsed, [
    { distRel: 'tokens.css', localRel: 'design/tokens/tokens.css' },
    { distRel: 'aliases/hypergit.css', localRel: 'design/tokens/hypergit.css' },
  ]);

  assert.throws(() => parseMappings(''), /No token mappings/);
  assert.throws(() => parseMappings('../evil.css:design/tokens.css'), /Unsafe token mapping/);
});

test('checkTokenDrift passes when files match and fails when downstream diverges or is missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shs-drift-test-'));
  try {
    const distDir = path.join(tmpDir, 'dist');
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(distDir, 'static'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'design'), { recursive: true });

    const css = ':root { --shs-color-surface-void: #09090B; }\n';
    fs.writeFileSync(path.join(distDir, 'static', 'demo.tokens.css'), css, 'utf8');
    fs.writeFileSync(path.join(repoDir, 'design', 'tokens.css'), css, 'utf8');

    const okResult = checkTokenDrift({
      distDir,
      repoDir,
      mappings: 'static/demo.tokens.css:design/tokens.css',
    });
    assert.equal(okResult.ok, true);
    assert.equal(okResult.checkedCount, 1);

    // Diverge downstream file
    fs.writeFileSync(path.join(repoDir, 'design', 'tokens.css'), ':root { --shs-color-surface-void: #000000; }\n', 'utf8');
    const divergedResult = checkTokenDrift({
      distDir,
      repoDir,
      mappings: 'static/demo.tokens.css:design/tokens.css',
    });
    assert.equal(divergedResult.ok, false);
    assert.equal(divergedResult.drifted.length, 1);
    assert.match(divergedResult.drifted[0].reason, /Content diverged/);

    // Missing downstream file
    fs.unlinkSync(path.join(repoDir, 'design', 'tokens.css'));
    const missingResult = checkTokenDrift({
      distDir,
      repoDir,
      mappings: 'static/demo.tokens.css:design/tokens.css',
    });
    assert.equal(missingResult.ok, false);
    assert.match(missingResult.drifted[0].reason, /Missing downstream token file/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
