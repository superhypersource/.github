import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { auditRepository, scanContent } from '../scripts/check-typography-floor.mjs';

const SCRIPT_PATH = path.resolve(import.meta.dirname, '../scripts/check-typography-floor.mjs');

describe('check-typography-floor', () => {
  it('flags Tailwind text-[Npx], CSS font-size, and inline fontSize below 12px', () => {
    const sample = [
      '<span className="text-[11px] sm:text-[10px]">Label</span>',
      '.badge { font-size: 10px; }',
      '.meta { font-size: 11.5px; }',
      '<div style={{ fontSize: 11.5 }}>Meta</div>',
      '<div style={{ fontSize: "9px" }}>Tiny</div>',
    ].join('\n');

    const hits = scanContent(sample, 'src/App.tsx');
    assert.equal(hits.length, 6);
    assert.deepEqual(
      hits.map((h) => h.match),
      ['text-[11px]', 'text-[10px]', 'font-size: 10px', 'font-size: 11.5px', 'fontSize: 11.5', 'fontSize: "9px"'],
    );
  });

  it('passes on 12px+ values and semantic design tokens', () => {
    const clean = [
      '<span className="text-xs text-mono-sm text-[12px] text-[14px]">Label</span>',
      '.badge { font-size: var(--shs-typography-font-size-xs); }',
      '.meta { font-size: var(--hg-font-size-xs); }',
      '.body { font-size: 12px; }',
      '<div style={{ fontSize: 12 }}>Meta</div>',
      '<div style={{ fontSize: "var(--hg-font-size-xs)" }}>Token</div>',
    ].join('\n');

    const hits = scanContent(clean, 'src/App.tsx');
    assert.equal(hits.length, 0);
  });

  it('ignores non-UI code-generation templates via explicit path ignore list', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'typography-guard-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src/services'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'src/components'), { recursive: true });

      // Ignored non-UI template files may contain sub-12px strings
      fs.writeFileSync(
        path.join(tmpDir, 'src/services/generativeUiEngine.ts'),
        'export const css = "font-size: 10px;";\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src/services/webcontainer.ts'),
        'export const tpl = "text-[11px]";\n',
      );
      // Clean UI file
      fs.writeFileSync(
        path.join(tmpDir, 'src/components/Card.tsx'),
        'export const Card = () => <div className="text-xs">OK</div>;\n',
      );

      const cleanResult = auditRepository({ rootDir: tmpDir });
      assert.equal(cleanResult.violations.length, 0);
      assert.equal(cleanResult.filesScanned, 1);

      // Adding a violation in a UI file causes CLI to fail
      fs.writeFileSync(
        path.join(tmpDir, 'src/components/Bad.tsx'),
        'export const Bad = () => <div className="text-[11px]" style={{ fontSize: 11.5 }}>Bad</div>;\n',
      );

      assert.throws(() => {
        execFileSync(process.execPath, [SCRIPT_PATH, '--root', tmpDir], {
          stdio: 'pipe',
        });
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
