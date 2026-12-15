import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createReporter,
  escapeWorkflowData,
  escapeWorkflowProperty,
  formatAnnotation,
  formatStepSummary,
} from '../scripts/ci-test-reporter.mjs';

async function collectOutput(reporter, events) {
  async function* stream() {
    for (const event of events) {
      yield event;
    }
  }
  const chunks = [];
  for await (const chunk of reporter(stream())) {
    chunks.push(chunk);
  }
  return chunks.join('');
}

test('escapeWorkflowProperty and escapeWorkflowData escape GitHub Actions special characters', () => {
  assert.equal(escapeWorkflowProperty('a:b,c%d\ne\rf'), 'a%3Ab%2Cc%25d%0Ae%0Df');
  assert.equal(escapeWorkflowData('err: 100%, line1\nline2\r'), 'err: 100%25, line1%0Aline2%0D');
});

test('formatAnnotation emits file, line, col, title, and single-line message', () => {
  const annotation = formatAnnotation({
    name: 'handles: commas, colons',
    file: 'tests/example.test.mjs',
    line: 42,
    column: 5,
    message: 'Expected 1 to equal 2\nsecond line ignored',
  });
  assert.equal(
    annotation,
    '::error file=tests/example.test.mjs,line=42,col=5,title=handles%3A commas%2C colons::Expected 1 to equal 2\n',
  );
});

test('reporter stays silent locally when GITHUB_ACTIONS and GITHUB_STEP_SUMMARY are unset', async () => {
  const reporter = createReporter({ env: {}, cwd: '/repo' });
  const output = await collectOutput(reporter, [
    {
      type: 'test:fail',
      data: {
        name: 'failing test',
        file: '/repo/tests/sample.test.mjs',
        line: 10,
        column: 1,
        details: { error: new Error('boom') },
      },
    },
  ]);
  assert.equal(output, '');
});

test('reporter deduplicates subtestsFailed wrapper and writes annotations + bounded summary', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-reporter-test-'));
  const summaryFile = path.join(tmpDir, 'summary.md');

  try {
    const reporter = createReporter({
      env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryFile },
      cwd: '/repo',
    });

    const leafErr = Object.assign(new Error('test failed'), {
      failureType: 'testCodeFailure',
      cause: new Error('expected true to be false'),
    });
    const wrapperErr = Object.assign(new Error('1 subtest failed'), {
      failureType: 'subtestsFailed',
    });

    const output = await collectOutput(reporter, [
      { type: 'test:pass', data: { name: 'passing test' } },
      {
        type: 'test:fail',
        data: {
          name: 'leaf assertion',
          file: '/repo/tests/demo.test.mjs',
          line: 17,
          column: 3,
          details: { error: leafErr },
        },
      },
      {
        type: 'test:fail',
        data: {
          name: 'parent suite',
          file: '/repo/tests/demo.test.mjs',
          line: 5,
          column: 1,
          details: { error: wrapperErr },
        },
      },
    ]);

    assert.equal(
      output,
      '::error file=tests/demo.test.mjs,line=17,col=3,title=leaf assertion::expected true to be false\n',
    );

    const summary = fs.readFileSync(summaryFile, 'utf8');
    assert.match(summary, /### Node Test Results/);
    assert.match(summary, /Passed: \*\*1\*\* \| Failed: \*\*1\*\*/);
    assert.match(summary, /\*\*leaf assertion\*\* \(`tests\/demo\.test\.mjs:17`\)/);
    assert.match(summary, /expected true to be false/);
    assert.doesNotMatch(summary, /parent suite/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatStepSummary truncates oversized failure payloads cleanly', () => {
  const summary = formatStepSummary({
    passed: 0,
    failed: 1,
    skipped: 0,
    todo: 0,
    failures: [
      {
        name: 'huge failure',
        file: 'tests/big.test.mjs',
        line: 1,
        message: 'x'.repeat(5000),
        stack: 'y'.repeat(5000),
      },
    ],
    maxBytes: 512,
  });
  assert.ok(Buffer.byteLength(summary, 'utf8') <= 513);
  assert.match(summary, /\.\.\. \[truncated\]/);
});

test('end-to-end node --test emits workflow annotation and step summary on failing test', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-reporter-e2e-'));
  const failingTestFile = path.join(tmpDir, 'deliberate-fail.test.mjs');
  const summaryFile = path.join(tmpDir, 'step-summary.md');

  try {
    fs.writeFileSync(
      failingTestFile,
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "test('deliberate failure case', () => {",
        "  assert.equal(1, 2, 'numbers should match');",
        '});',
      ].join('\n'),
      'utf8',
    );

    const childEnv = {
      ...process.env,
      GITHUB_ACTIONS: 'true',
      GITHUB_STEP_SUMMARY: summaryFile,
    };
    delete childEnv.NODE_TEST_CONTEXT;

    const result = spawnSync(
      process.execPath,
      [
        '--test',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=./scripts/ci-test-reporter.mjs',
        '--test-reporter-destination=stdout',
        failingTestFile,
      ],
      {
        cwd: process.cwd(),
        env: childEnv,
        encoding: 'utf8',
      },
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /::error .*title=deliberate failure case::numbers should match/);

    const summary = fs.readFileSync(summaryFile, 'utf8');
    assert.match(summary, /deliberate failure case/);
    assert.match(summary, /numbers should match/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
