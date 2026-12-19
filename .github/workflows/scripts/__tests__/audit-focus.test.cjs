/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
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

test('companion tests require a primary edit and an area-specific allowance', () => {
  const libTest = 'src/lib/__tests__/parser.test.ts';
  const apiTest = 'src/app/api/__tests__/users.test.ts';
  const lib = findArea('lib');
  assert.deepEqual(validateChangedFiles([libTest], lib).invalid, [libTest]);
  assert.deepEqual(
    validateChangedFiles(['src/lib/parser.ts', libTest, apiTest], lib).invalid,
    [apiTest],
  );
  assert.deepEqual(
    validateChangedFiles(
      ['src/components/Button.tsx', libTest],
      findArea('components'),
    ).invalid,
    [libTest],
  );
  assert.equal(
    validateChangedFiles(
      ['src/app/api/users/route.ts', apiTest],
      findArea('api-routes'),
    ).valid,
    true,
  );
  assert.equal(
    validateChangedFiles([libTest, apiTest], findArea('tests')).valid,
    true,
  );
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
      [
        'scripts/example.cjs',
        'scripts/__tests__/example.test.cjs',
        'eslint.config.mjs',
        'postcss.config.mjs',
      ],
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
  assert.throws(
    () =>
      validateChangedFiles([], {
        path: 'src',
        companionTestGlob: '**/*.test.ts',
      }),
    /invalid audit focus/,
  );
});

test('worktree guard verifies the ledger before excluding it from edit checks', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-focus-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.mkdirSync(path.join(cwd, '.planning'));
  const ledger = '.planning/audit-backlog.json';
  const ledgerPath = path.join(cwd, ledger);
  fs.writeFileSync(ledgerPath, '{}');
  git('add', '--', ledger);
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=.git/hooks',
    'commit',
    '-qm',
    'Baseline',
  );

  const output = path.join(cwd, '.git', 'audit-output');
  const env = {
    ...process.env,
    BASELINE: git('rev-parse', 'HEAD'),
    AUDIT_AREA: 'agent-tooling',
    GITHUB_OUTPUT: output,
  };
  const check = (expectedLedger) =>
    spawnSync(
      process.execPath,
      [require.resolve('../audit-focus.cjs'), 'check-worktree'],
      {
        cwd,
        encoding: 'utf8',
        env: { ...env, EXPECTED_LEDGER: expectedLedger },
      },
    );

  fs.writeFileSync(ledgerPath, '{"findings":[]}');
  assert.match(check('').stderr, /Out-of-focus changes/);
  const expected = git('hash-object', ledger);
  const result = check(expected);
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(output, 'utf8'), /^has_changes=false/m);
  assert.match(fs.readFileSync(output, 'utf8'), /^changed_files=\[\]$/m);

  fs.writeFileSync(path.join(cwd, 'scratch.txt'), 'scratch');
  assert.match(check(expected).stderr, /Out-of-focus changes:.*scratch.txt/);
  fs.writeFileSync(ledgerPath, '{"changed":true}');
  assert.match(check(expected).stderr, /Workflow ledger changed after append/);
});
