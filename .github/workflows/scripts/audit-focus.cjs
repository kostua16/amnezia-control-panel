/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { posix } = require('node:path');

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
    companionTestGlob: 'src/lib/__tests__/*.test.ts',
    description: 'Library and utility code: pure functions, edge cases, types',
  },
  {
    name: 'api-routes',
    path: 'src/app/api',
    exclude: ['src/app/api/__tests__'],
    companionTestGlob: 'src/app/api/__tests__/*.test.ts',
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
    paths: [
      'scripts',
      'prisma',
      'prisma.config.ts',
      'docker',
      'eslint.config.mjs',
      'postcss.config.mjs',
    ],
    exclude: ['scripts/__tests__'],
    companionTestGlob: 'scripts/__tests__/*.test.cjs',
  },
  {
    name: 'workflow-tooling',
    paths: ['.github/workflows', '.github/actions'],
    reportOnly: true,
  },
  {
    name: 'agent-tooling',
    paths: [
      '.claude/hooks',
      '.claude/scripts',
      '.claude/agents',
      '.claude/skills',
      '.claude/commands',
    ],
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
  const excluded = area.exclude?.length
    ? ` (excluding ${area.exclude.join(', ')})`
    : '';
  const companion = area.companionTestGlob
    ? `; companion tests for in-focus fixes: ${area.companionTestGlob}`
    : '';
  return roots + excluded + companion;
}

function parseChangedFiles(raw) {
  if (Array.isArray(raw)) return raw.map(normalizePath).filter(Boolean);
  return String(raw ?? '')
    .split(/\r?\n/)
    .map(normalizePath)
    .filter(Boolean);
}

function focusContains(focus) {
  const paths = focus?.paths ?? [focus?.path];
  const excluded = focus?.exclude === undefined ? [] : focus.exclude;
  const validPath = (path) =>
    typeof path === 'string' &&
    normalizePath(path).length > 0 &&
    !/^[\/]|^[A-Za-z]:/.test(normalizePath(path)) &&
    !normalizePath(path)
      .split('/')
      .some((part) => part === '.' || part === '..');
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    !paths.every(validPath) ||
    !Array.isArray(excluded) ||
    !excluded.every(validPath) ||
    (focus.companionTestGlob !== undefined &&
      (typeof focus.companionTestGlob !== 'string' ||
        !/^[\w./-]+\/\*\.test\.(?:ts|cjs)$/.test(focus.companionTestGlob) ||
        !excluded.includes(posix.dirname(focus.companionTestGlob))))
  ) {
    throw new Error('Missing or invalid audit focus paths');
  }
  return (file) =>
    validPath(file) &&
    paths.some((path) => isWithinPath(file, path)) &&
    !excluded.some((path) => isWithinPath(file, path));
}

function validateChangedFiles(changedFiles, focus) {
  const files = parseChangedFiles(changedFiles);
  const inFocus = focusContains(focus);
  if (focus.reportOnly) {
    return { valid: files.length === 0, files, invalid: files };
  }
  const hasPrimaryChange = files.some(inFocus);
  const invalid = files.filter(
    (file) =>
      !inFocus(file) &&
      !(
        hasPrimaryChange &&
        focus.companionTestGlob &&
        posix.matchesGlob(file, focus.companionTestGlob)
      ),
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
  fs.appendFileSync(
    GITHUB_OUTPUT,
    `has_changes=${result.files.length > 0}\nchanged_files=${JSON.stringify(result.files)}\n`,
  );
}

function runCli() {
  const mode = process.argv[2];
  if (mode === 'describe') {
    const area = findArea(getArg('--area'));
    focusContains(area);
    process.stdout.write(
      focusClause(area) + (area.reportOnly ? ' (report findings only)' : ''),
    );
  } else if (mode === 'check-worktree') {
    checkWorktree();
  } else {
    process.stderr.write(
      `audit-focus: unknown mode "${mode}" (describe|check-worktree)\n`,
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
  parseChangedFiles,
  findArea,
  focusContains,
  validateChangedFiles,
};

if (require.main === module) {
  runCli();
}
