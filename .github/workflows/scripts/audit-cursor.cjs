const { execFileSync } = require('node:child_process');
const { FOCUS_AREAS } = require('./audit-focus.cjs');

const areas = FOCUS_AREAS.map(({ name }) => name);

function readState(comments, ref) {
  const marker = `<!-- afx-e01:${Buffer.from(ref).toString('hex')} -->`;
  const matches = comments.filter(
    ({ body, user }) =>
      user?.login === 'github-actions[bot]' && body?.split('\n')[0] === marker,
  );
  if (matches.length === 0) {
    return { marker, id: null, completed: 0, next: areas[0] };
  }
  if (matches.length !== 1) throw new Error('Duplicate audit cursor');
  const [{ id, body }] = matches;
  const state = JSON.parse(body.slice(marker.length));
  if (
    state.version !== 1 ||
    !Number.isSafeInteger(state.completed) ||
    state.completed < 1 ||
    !areas.includes(state.next)
  ) {
    throw new Error('Invalid audit cursor state');
  }
  return { marker, id, completed: state.completed, next: state.next };
}

function nextState(state, runNumber, expected, area) {
  if (runNumber <= state.completed) return null;
  if (state.completed !== expected || state.next !== area) {
    throw new Error('Audit cursor changed since selection');
  }
  return {
    version: 1,
    completed: runNumber,
    next: areas[(areas.indexOf(area) + 1) % areas.length],
  };
}

function main() {
  const { CURSOR_ISSUE, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_RUN_NUMBER } =
    process.env;
  const runNumber = Number(GITHUB_RUN_NUMBER);
  if (!Number.isSafeInteger(runNumber) || runNumber < 1 || !GITHUB_REF) {
    throw new Error('Missing audit run metadata');
  }
  if (!CURSOR_ISSUE || !/^[1-9][0-9]*$/.test(CURSOR_ISSUE)) {
    throw new Error('CURSOR_ISSUE must be a positive issue number');
  }
  const issue = `repos/${GITHUB_REPOSITORY}/issues/${CURSOR_ISSUE}/comments`;
  const comments = JSON.parse(
    execFileSync('gh', ['api', '--paginate', '--slurp', issue], {
      encoding: 'utf8',
      // The cursor issue can accumulate many pages of comments.
      maxBuffer: 32 * 1024 * 1024,
    }),
  ).flat();
  const state = readState(comments, GITHUB_REF);
  if (process.argv[2] === 'read') {
    process.stdout.write(
      JSON.stringify({
        area: state.next,
        completed: state.completed,
        skip: runNumber <= state.completed,
      }),
    );
    return;
  }
  if (process.argv[2] !== 'advance') throw new Error('Unknown cursor command');
  const next = nextState(
    state,
    runNumber,
    Number(process.env.EXPECTED_COMPLETED),
    process.env.AUDIT_AREA,
  );
  if (!next) return;
  const endpoint = state.id
    ? `repos/${GITHUB_REPOSITORY}/issues/comments/${state.id}`
    : issue;
  execFileSync('gh', [
    'api',
    '--method',
    state.id ? 'PATCH' : 'POST',
    endpoint,
    '-f',
    `body=${state.marker}\n${JSON.stringify(next)}`,
  ]);
}

module.exports = { readState, nextState };
if (require.main === module) main();
