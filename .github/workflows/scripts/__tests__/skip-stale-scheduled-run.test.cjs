/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  ACTIVE_STATUSES,
  decideSkip,
} = require('../skip-stale-scheduled-run.cjs');

const SCRIPT = path.join(__dirname, '..', 'skip-stale-scheduled-run.cjs');

const NOW = '2026-11-23T15:07:00Z';

function runEntry(overrides = {}) {
  return {
    databaseId: 2,
    event: 'schedule',
    status: 'queued',
    createdAt: NOW,
    updatedAt: NOW,
    headBranch: 'main',
    ...overrides,
  };
}

// ── decideSkip: non-schedule events never skip ────────────────────

test('workflow_dispatch event never skips', () => {
  const result = decideSkip({
    event: 'workflow_dispatch',
    runId: '2',
    runs: [runEntry()],
  });
  assert.equal(result.skip, false);
  assert.match(result.reason, /not scheduled/);
});

test('push event never skips', () => {
  const result = decideSkip({ event: 'push', runId: '2', runs: [] });
  assert.equal(result.skip, false);
});

// ── decideSkip: fail-open paths ───────────────────────────────────

test('missing own run in listing fails open', () => {
  const result = decideSkip({
    event: 'schedule',
    runId: '99',
    runs: [runEntry()],
  });
  assert.equal(result.skip, false);
  assert.match(result.reason, /failing open/);
});

test('unparsable own createdAt fails open', () => {
  const result = decideSkip({
    event: 'schedule',
    runId: '2',
    runs: [runEntry({ createdAt: 'not-a-date' })],
  });
  assert.equal(result.skip, false);
  assert.match(result.reason, /failing open/);
});

test('no previous same-branch run proceeds', () => {
  const result = decideSkip({
    event: 'schedule',
    runId: '2',
    runs: [runEntry()],
  });
  assert.equal(result.skip, false);
  assert.match(result.reason, /no previous/);
});

// ── decideSkip: stacked-run detection ─────────────────────────────

test('previous run finished after this run was created skips', () => {
  const result = decideSkip({
    event: 'schedule',
    runId: '2',
    runs: [
      runEntry(),
      runEntry({
        databaseId: 1,
        status: 'completed',
        createdAt: '2026-11-23T14:07:00Z',
        updatedAt: '2026-11-23T15:21:00Z', // finished after 15:07 fire time
      }),
    ],
  });
  assert.equal(result.skip, true);
  assert.match(result.reason, /queued behind/);
});

test('previous run still in_progress at gate time skips', () => {
  const result = decideSkip({
    event: 'schedule',
    runId: '2',
    runs: [
      runEntry(),
      runEntry({
        databaseId: 1,
        status: 'in_progress',
        createdAt: '2026-11-23T14:07:00Z',
        updatedAt: '2026-11-23T15:06:00Z',
      }),
    ],
  });
  assert.equal(result.skip, true);
  assert.match(result.reason, /in_progress/);
});

test('every active gh status is treated as unfinished', () => {
  // Hard-coded on purpose: reading the list back from ACTIVE_STATUSES
  // would let a status removed from the constant silently shrink coverage.
  const activeStatuses = [
    'queued',
    'in_progress',
    'waiting',
    'pending',
    'requested',
  ];
  assert.deepEqual(
    [...ACTIVE_STATUSES].sort(),
    [...activeStatuses].sort(),
    'ACTIVE_STATUSES must match the pinned gh status list',
  );
  for (const status of activeStatuses) {
    const result = decideSkip({
      event: 'schedule',
      runId: '2',
      runs: [
        runEntry(),
        runEntry({
          databaseId: 1,
          status,
          createdAt: '2026-11-23T14:07:00Z',
          updatedAt: '2026-11-23T15:06:00Z',
        }),
      ],
    });
    assert.equal(result.skip, true, `status ${status} should skip`);
  }
});

test('previous run completed before fire time proceeds', () => {
  const result = decideSkip({
    event: 'schedule',
    runId: '2',
    runs: [
      runEntry(),
      runEntry({
        databaseId: 1,
        status: 'completed',
        createdAt: '2026-11-23T14:07:00Z',
        updatedAt: '2026-11-23T14:29:00Z',
      }),
    ],
  });
  assert.equal(result.skip, false);
  assert.match(result.reason, /completed before fire time/);
});

// ── decideSkip: candidate filtering ───────────────────────────────

test('runs created after this run are excluded', () => {
  const result = decideSkip({
    event: 'schedule',
    runId: '2',
    runs: [
      runEntry(),
      runEntry({
        databaseId: 3,
        status: 'in_progress',
        createdAt: '2026-11-23T16:07:00Z',
        updatedAt: '2026-11-23T16:08:00Z',
      }),
      runEntry({
        databaseId: 1,
        status: 'completed',
        createdAt: '2026-11-23T14:07:00Z',
        updatedAt: '2026-11-23T14:29:00Z',
      }),
    ],
  });
  assert.equal(result.skip, false);
});

test('previous run on another branch is excluded', () => {
  const result = decideSkip({
    event: 'schedule',
    runId: '2',
    runs: [
      runEntry(),
      runEntry({
        databaseId: 1,
        status: 'in_progress',
        createdAt: '2026-11-23T14:07:00Z',
        updatedAt: '2026-11-23T15:06:00Z',
        headBranch: 'feature/x',
      }),
    ],
  });
  assert.equal(result.skip, false);
});

test('newest eligible run wins; ties break on higher databaseId', () => {
  const result = decideSkip({
    event: 'schedule',
    runId: '2',
    runs: [
      runEntry(),
      runEntry({
        databaseId: 4,
        status: 'completed',
        createdAt: '2026-11-23T14:07:00Z',
        updatedAt: '2026-11-23T14:20:00Z',
      }),
      runEntry({
        databaseId: 5,
        status: 'completed',
        createdAt: '2026-11-23T14:07:00Z',
        updatedAt: '2026-11-23T15:30:00Z', // same createdAt, higher id
      }),
    ],
  });
  assert.equal(result.skip, true);
  assert.match(result.reason, /#5/);
});

// ── CLI end-to-end with a fake gh on PATH ─────────────────────────

function withFakeGh(t, env) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fakegh-'));
  const ghPath = path.join(bin, 'gh');
  fs.writeFileSync(
    ghPath,
    [
      '#!/bin/sh',
      'if [ -n "$FAKE_GH_FORBIDDEN" ]; then echo "gh must not be called" >&2; exit 3; fi',
      'if [ -n "$FAKE_GH_FAIL" ]; then echo "gh boom" >&2; exit 1; fi',
      'if [ -n "$FAKE_GH_BAD_JSON" ]; then printf \'not json\\n\'; exit 0; fi',
      'printf \'%s\' "$FAKE_GH_RUNS_JSON"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  return {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    ...env,
  };
}

function runCli(env) {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'ghout-'));
  const outputFile = path.join(output, 'out.txt');
  const stdout = execFileSync(
    process.execPath,
    [
      SCRIPT,
      '--repo',
      'owner/repo',
      '--workflow',
      'workflow-health-optimize.yml',
      '--github-output',
      outputFile,
    ],
    { env: { ...env, GITHUB_OUTPUT: outputFile }, encoding: 'utf8' },
  );
  const content = fs.readFileSync(outputFile, 'utf8');
  fs.rmSync(output, { recursive: true, force: true });
  return { stdout, content };
}

const STACKED_JSON = JSON.stringify([
  runEntry(),
  runEntry({
    databaseId: 1,
    status: 'completed',
    createdAt: '2026-11-23T14:07:00Z',
    updatedAt: '2026-11-23T15:21:00Z',
  }),
]);

test('CLI writes skip=true for a stacked scheduled run', (t) => {
  const { stdout, content } = runCli(
    withFakeGh(t, {
      GITHUB_EVENT_NAME: 'schedule',
      GITHUB_RUN_ID: '2',
      FAKE_GH_RUNS_JSON: STACKED_JSON,
    }),
  );
  assert.match(stdout, /skip=true/);
  assert.match(content, /skip<<[^\n]*\ntrue\n/);
});

test('CLI fails open when gh errors', (t) => {
  const { stdout, content } = runCli(
    withFakeGh(t, {
      GITHUB_EVENT_NAME: 'schedule',
      GITHUB_RUN_ID: '2',
      FAKE_GH_FAIL: '1',
    }),
  );
  assert.match(stdout, /skip=false/);
  assert.match(content, /skip<<[^\n]*\nfalse\n/);
});

test('CLI fails open on an unparseable gh payload', (t) => {
  const { stdout } = runCli(
    withFakeGh(t, {
      GITHUB_EVENT_NAME: 'schedule',
      GITHUB_RUN_ID: '2',
      FAKE_GH_BAD_JSON: '1',
    }),
  );
  assert.match(stdout, /skip=false/);
  assert.match(stdout, /failing open/);
});

test('CLI never calls gh for a dispatched run', (t) => {
  const { stdout, content } = runCli(
    withFakeGh(t, {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_RUN_ID: '2',
      FAKE_GH_FORBIDDEN: '1',
    }),
  );
  assert.match(stdout, /skip=false/);
  assert.match(content, /skip<<[^\n]*\nfalse\n/);
});
