/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isWithinPath,
  findArea,
  validateChangedFiles,
} = require('../audit-focus.cjs');

test('isWithinPath requires a real path boundary', () => {
  assert.equal(
    isWithinPath('src/components/Button.tsx', 'src/components'),
    true,
  );
  assert.equal(
    isWithinPath('src/components-extra/Button.tsx', 'src/components'),
    false,
  );
});

test('validateChangedFiles accepts files inside the selected focus', () => {
  const result = validateChangedFiles(
    'src/lib/a.ts\nsrc/lib/__tests__/a.test.ts\n',
    findArea('lib'),
  );
  assert.equal(result.valid, true);
  assert.deepEqual(result.invalid, []);
});

test('validateChangedFiles rejects files outside the selected focus', () => {
  const result = validateChangedFiles(
    'src/lib/a.ts\nsrc/components/Button.tsx\n',
    findArea('lib'),
  );
  assert.equal(result.valid, false);
  assert.deepEqual(result.invalid, ['src/components/Button.tsx']);
});

test('validateChangedFiles rejects excluded paths', () => {
  const result = validateChangedFiles(
    'src/app/page.tsx\nsrc/app/api/users/route.ts\n',
    findArea('app-pages'),
  );
  assert.equal(result.valid, false);
  assert.deepEqual(result.invalid, ['src/app/api/users/route.ts']);
});

test('validateChangedFiles accepts an empty diff', () => {
  const result = validateChangedFiles('', findArea('components'));
  assert.equal(result.valid, true);
  assert.deepEqual(result.files, []);
});

test('multi-path focus, report-only scope and tooling companion tests', () => {
  assert.equal(
    validateChangedFiles(['src/proxy.ts', 'server.mjs'], findArea('runtime'))
      .valid,
    true,
  );
  assert.equal(
    validateChangedFiles(
      ['.claude/agents/example.md'],
      findArea('agent-tooling'),
    ).valid,
    false,
  );
  assert.equal(
    validateChangedFiles(
      ['scripts/example.cjs', 'scripts/__tests__/example.test.cjs'],
      findArea('tooling'),
    ).valid,
    true,
  );
  assert.throws(
    () => validateChangedFiles([], { path: 'src', exclude: 'src/lib' }),
    /invalid audit focus/,
  );
  assert.throws(
    () => validateChangedFiles([], { paths: ['src/../scripts'] }),
    /invalid audit focus/,
  );
});
