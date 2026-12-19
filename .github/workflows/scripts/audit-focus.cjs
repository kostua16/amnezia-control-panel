/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const FOCUS_AREAS = [
  {
    name: 'components',
    path: 'src/components',
    description:
      'React UI components: props validation, accessibility, performance',
  },
  {
    name: 'hooks',
    path: 'src/hooks',
    description:
      'Custom React hooks: dependency arrays, cleanup, error handling',
  },
  {
    name: 'lib',
    path: 'src/lib',
    exclude: ['src/lib/__tests__'],
    description: 'Library and utility code: pure functions, edge cases, types',
  },
  {
    name: 'api-routes',
    path: 'src/app/api',
    exclude: ['src/app/api/__tests__'],
    description:
      'API route handlers: input validation, error responses, auth checks',
  },
  {
    name: 'app-pages',
    path: 'src/app',
    exclude: ['src/app/api'],
    description:
      'App pages, layouts, and non-API routes: data fetching, loading states',
  },
  {
    name: 'types',
    path: 'src/types',
    description:
      'TypeScript type definitions: completeness, correctness, exports',
  },
  {
    name: 'tests',
    paths: ['src/lib/__tests__', 'src/app/api/__tests__', 'scripts/__tests__'],
  },
  {
    name: 'runtime',
    paths: [
      'src/proxy.ts',
      'server.mjs',
      'instrumentation.ts',
      'instrumentation.node.ts',
      'next.config.ts',
      'src/instrumentation.ts',
      'src/instrumentation.node.ts',
    ],
  },
  {
    name: 'tooling',
    paths: ['scripts', 'prisma', 'prisma.config.ts', 'docker'],
    exclude: ['scripts/__tests__'],
  },
  {
    name: 'workflow-tooling',
    paths: ['.github/workflows', '.github/actions'],
    reportOnly: true,
  },
  {
    name: 'agent-tooling',
    paths: ['.claude/hooks', '.claude/scripts'],
    reportOnly: true,
  },
];

function getArg(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  return process.argv[index + 1] ?? null;
}

function normalizePath(filePath) {
  return String(filePath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
}

function isWithinPath(filePath, rootPath) {
  const file = normalizePath(filePath);
  const root = normalizePath(rootPath);
  return file === root || file.startsWith(`${root}/`);
}

function focusClause(area) {
  const roots = (area.paths ?? [area.path]).join(', ');
  const exclude = Array.isArray(area.exclude) ? area.exclude : [];
  return exclude.length ? `${roots} (excluding ${exclude.join(', ')})` : roots;
}

function parseRunNumber(value) {
  const runNumber = Number(value);
  if (!Number.isInteger(runNumber) || runNumber <= 0) {
    throw new Error(`invalid run number: ${value}`);
  }
  return runNumber;
}

function selectFocus(runNumberValue, focusAreas = FOCUS_AREAS) {
  const total = Array.isArray(focusAreas) ? focusAreas.length : 0;
  if (total === 0) {
    throw new Error('no focus areas configured');
  }
  const runNumber = parseRunNumber(runNumberValue);
  const index = (runNumber - 1) % total;
  const area = focusAreas[index];
  const exclude = Array.isArray(area.exclude) ? area.exclude : [];
  return {
    name: String(area.name ?? ''),
    path: String(area.path ?? ''),
    exclude,
    description: String(area.description ?? ''),
    focus_clause: focusClause(area),
    index,
    total,
    run_number: runNumber,
  };
}

function parseChangedFiles(raw) {
  if (Array.isArray(raw)) return raw.map(normalizePath).filter(Boolean);
  return String(raw ?? '')
    .split(/\r?\n/)
    .map(normalizePath)
    .filter(Boolean);
}

function validateChangedFiles(changedFiles, focus) {
  const files = parseChangedFiles(changedFiles);
  const paths = focus?.paths ?? [focus?.path];
  if (
    !paths.length ||
    paths.some((path) => !normalizePath(path) || path === '.')
  ) {
    throw new Error('Missing or invalid audit focus paths');
  }
  if (focus.reportOnly) {
    return { valid: files.length === 0, files, invalid: files };
  }
  const excluded = Array.isArray(focus.exclude) ? focus.exclude : [];
  const inFocus = (file) =>
    paths.some((path) => isWithinPath(file, path)) &&
    !excluded.some((path) => isWithinPath(file, path));
  const runnableTest =
    /^(?:src\/lib|src\/app\/api)\/__tests__\/[^/]+\.test\.ts$/;
  const hasPrimaryChange = files.some(
    (file) => inFocus(file) && !runnableTest.test(file),
  );
  const invalid = files.filter(
    (file) => !inFocus(file) && !(hasPrimaryChange && runnableTest.test(file)),
  );
  return { valid: invalid.length === 0, files, invalid };
}

function findArea(name) {
  const area = FOCUS_AREAS.find((entry) => entry.name === name);
  if (!area) throw new Error('Unknown audit focus area');
  return area;
}

function checkWorktree() {
  const { BASELINE, AUDIT_AREA, EXPECTED_LEDGER, GITHUB_OUTPUT } = process.env;
  if (!BASELINE || !GITHUB_OUTPUT) throw new Error('Missing audit baseline');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  if (git('rev-parse', 'HEAD').trim() !== BASELINE) {
    throw new Error('Audit changed the baseline commit');
  }
  const ledger = '.planning/audit-backlog.json';
  const files = [
    ...git('diff', '--no-renames', '--name-only', '-z', BASELINE, '--').split(
      '\0',
    ),
    ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
  ].filter(Boolean);
  if (
    EXPECTED_LEDGER &&
    git('hash-object', ledger).trim() !== EXPECTED_LEDGER
  ) {
    throw new Error('Workflow ledger changed after append');
  }
  const result = validateChangedFiles(
    files.filter((file) => !(EXPECTED_LEDGER && file === ledger)),
    findArea(AUDIT_AREA),
  );
  if (!result.valid) {
    throw new Error(`Out-of-focus changes: ${JSON.stringify(result.invalid)}`);
  }
  fs.appendFileSync(GITHUB_OUTPUT, `has_changes=${files.length > 0}\n`);
}

function runSelect() {
  const out = selectFocus(getArg('--run-number'));
  process.stdout.write(JSON.stringify(out));
}

function runValidateChangedFiles() {
  const focusPath = getArg('--focus');
  const changedFilesPath = getArg('--changed-files');
  if (!focusPath || !changedFilesPath) {
    process.stderr.write(
      'audit-focus: validate-changed-files requires --focus and --changed-files\n',
    );
    process.exit(2);
  }
  const focus = JSON.parse(fs.readFileSync(focusPath, 'utf8'));
  const changedFiles = fs.readFileSync(changedFilesPath, 'utf8');
  const result = validateChangedFiles(changedFiles, focus);
  if (!result.valid) {
    for (const file of result.invalid) {
      process.stderr.write(
        `::error file=${file}::Audit focus "${focus.name}" permits changes only under ${focus.focus_clause}\n`,
      );
    }
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({ ok: true, checked: result.files.length }),
  );
}

function runCli() {
  const mode = process.argv[2];
  if (mode === 'select') {
    runSelect();
  } else if (mode === 'describe') {
    const area = findArea(getArg('--area'));
    process.stdout.write(
      focusClause(area) + (area.reportOnly ? ' (report findings only)' : ''),
    );
  } else if (mode === 'check-worktree') {
    checkWorktree();
  } else if (mode === 'validate-changed-files') {
    runValidateChangedFiles();
  } else {
    process.stderr.write(
      `audit-focus: unknown mode "${mode}" (select|validate-changed-files)\n`,
    );
    process.exit(2);
  }
}

module.exports = {
  FOCUS_AREAS,
  focusClause,
  getArg,
  isWithinPath,
  normalizePath,
  parseRunNumber,
  parseChangedFiles,
  selectFocus,
  validateChangedFiles,
};

if (require.main === module) {
  runCli();
}
