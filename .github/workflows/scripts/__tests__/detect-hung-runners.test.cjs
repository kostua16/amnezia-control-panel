/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SCHEMA_VERSION,
  ALERT_TITLE,
  percentileNearestRank,
  mapGhRun,
  fetchActiveRuns,
  fetchBaselineRuns,
  computeBaselines,
  classifyHungRuns,
  buildAlertBody,
  findOpenAlertIssue,
  fileHungRunnerAlert,
  cancelHungRun,
  detectHungRunners,
  compactSummary,
} = require('../detect-hung-runners.cjs');

// ── fixtures ──────────────────────────────────────────────────────────

const NOW = Date.parse('2026-12-05T01:00:00Z');

function ghRun(overrides = {}) {
  return {
    databaseId: overrides.databaseId ?? 2001,
    workflowName: overrides.workflowName ?? 'CI',
    event: overrides.event ?? 'push',
    status: overrides.status ?? 'queued',
    conclusion: overrides.conclusion ?? null,
    createdAt: overrides.createdAt ?? '2026-12-05T00:58:00Z',
    startedAt: overrides.startedAt ?? null,
    updatedAt:
      overrides.updatedAt ?? overrides.createdAt ?? '2026-12-05T00:58:00Z',
    url:
      overrides.url ??
      `https://github.com/o/r/actions/runs/${overrides.databaseId ?? 2001}`,
  };
}

function runListStdout(runs) {
  return JSON.stringify(runs);
}

// Sequential stub: each gh call shifts the next canned reply. Every call is
// recorded so assertions can inspect the exact gh argv handed over.
function makeGh(replies) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const reply = replies.shift() || { ok: true, stdout: '' };
    if (!reply.ok) {
      return { ok: false, stdout: '', error: reply.error || 'gh failed' };
    }
    return { ok: true, stdout: reply.stdout || '' };
  };
  gh.calls = calls;
  return gh;
}

function completedBaselineRuns(count, { durationSeconds = 300 } = {}) {
  const runs = [];
  for (let i = 0; i < count; i += 1) {
    const updatedAtMs = NOW - i * 3600_000;
    const startedAtMs = updatedAtMs - durationSeconds * 1000;
    runs.push(
      ghRun({
        databaseId: 9000 + i,
        workflowName: 'CI',
        status: 'completed',
        conclusion: 'success',
        createdAt: new Date(startedAtMs - 60_000).toISOString(),
        startedAt: new Date(startedAtMs).toISOString(),
        updatedAt: new Date(updatedAtMs).toISOString(),
      }),
    );
  }
  return runs;
}

// ── percentileNearestRank ─────────────────────────────────────────────

test('percentileNearestRank uses nearest-rank on sorted values', () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentileNearestRank(values, 95), 95);
  assert.equal(percentileNearestRank([10, 5, 1], 50), 5);
  assert.equal(percentileNearestRank([42], 95), 42);
});

test('percentileNearestRank returns null for no usable samples', () => {
  assert.equal(percentileNearestRank([], 95), null);
  assert.equal(percentileNearestRank([NaN, undefined], 95), null);
});

// ── mapGhRun ──────────────────────────────────────────────────────────

test('mapGhRun normalizes gh camelCase fields', () => {
  const run = mapGhRun(
    ghRun({ databaseId: 7, startedAt: '2026-12-05T00:50:00Z' }),
  );
  assert.equal(run.runId, 7);
  assert.equal(run.workflow, 'CI');
  assert.equal(run.startedAtMs, Date.parse('2026-12-05T00:50:00Z'));
  assert.equal(run.createdAtMs, Date.parse('2026-12-05T00:58:00Z'));
  assert.ok(run.url.includes('/runs/7'));
});

// ── fetchActiveRuns ───────────────────────────────────────────────────

test('fetchActiveRuns lists queued and in_progress separately and excludes the current run', () => {
  const gh = makeGh([
    {
      ok: true,
      stdout: runListStdout([
        ghRun({ databaseId: 11 }),
        ghRun({ databaseId: 12 }),
      ]),
    },
    {
      ok: true,
      stdout: runListStdout([
        ghRun({
          databaseId: 12,
          status: 'in_progress',
          startedAt: '2026-12-05T00:55:00Z',
        }),
        ghRun({
          databaseId: 13,
          status: 'in_progress',
          startedAt: '2026-12-05T00:56:00Z',
        }),
      ]),
    },
  ]);
  const result = fetchActiveRuns({ repo: 'o/r', excludeRunId: 12 }, gh);
  assert.deepEqual(result.errors, []);
  assert.equal(result.queued.length, 1);
  assert.equal(result.queued[0].runId, 11);
  assert.equal(result.inProgress.length, 1);
  assert.equal(result.inProgress[0].runId, 13);
  assert.equal(gh.calls.length, 2);
  assert.deepEqual(gh.calls[0].slice(4, 8), [
    '--status',
    'queued',
    '--limit',
    '100',
  ]);
  assert.deepEqual(gh.calls[1].slice(4, 8), [
    '--status',
    'in_progress',
    '--limit',
    '100',
  ]);
});

test('fetchActiveRuns records a listing failure without dropping the other listing', () => {
  const gh = makeGh([
    { ok: false, error: 'gh: HTTP 502' },
    {
      ok: true,
      stdout: runListStdout([ghRun({ databaseId: 21, status: 'in_progress' })]),
    },
  ]);
  const result = fetchActiveRuns({ repo: 'o/r' }, gh);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].scope, 'active-queued');
  assert.equal(result.queued.length, 0);
  assert.equal(result.inProgress.length, 1);
});

test('fetchActiveRuns fails closed on malformed gh run list JSON', () => {
  const gh = makeGh([
    { ok: true, stdout: '{"truncated": tru' },
    { ok: true, stdout: runListStdout([]) },
  ]);
  const result = fetchActiveRuns({ repo: 'o/r' }, gh);
  assert.equal(result.queued.length, 0);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].scope, 'active-queued');
  assert.equal(result.errors[0].detail, 'run-list-invalid-json');
});

// ── fetchBaselineRuns ─────────────────────────────────────────────────

test('fetchBaselineRuns filters conclusion, window, and computes durations', () => {
  const inWindow = completedBaselineRuns(2, { durationSeconds: 300 });
  const cancelled = ghRun({
    databaseId: 9100,
    status: 'completed',
    conclusion: 'cancelled',
    startedAt: '2026-12-04T20:00:00Z',
    updatedAt: '2026-12-04T20:00:10Z',
  });
  const outsideWindow = ghRun({
    databaseId: 9200,
    status: 'completed',
    conclusion: 'success',
    startedAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:10:00Z',
  });
  const gh = makeGh([
    {
      ok: true,
      stdout: runListStdout([...inWindow, cancelled, outsideWindow]),
    },
  ]);
  const result = fetchBaselineRuns(
    { repo: 'o/r', windowHours: 168, nowMs: NOW },
    gh,
  );
  assert.deepEqual(result.errors, []);
  assert.equal(result.runs.length, 2);
  assert.equal(result.runs[0].durationSeconds, 300);
  // The window is enforced by the API (`--created since..`), so --limit
  // caps volume instead of truncating busy repos ahead of rare workflows.
  const createdIdx = gh.calls[0].indexOf('--created');
  assert.ok(createdIdx > -1);
  assert.equal(
    gh.calls[0][createdIdx + 1],
    `${new Date(NOW - 168 * 3600_000).toISOString()}..`,
  );
});

test('fetchBaselineRuns fails closed on malformed gh run list JSON', () => {
  const gh = makeGh([{ ok: true, stdout: 'not json at all' }]);
  const result = fetchBaselineRuns({ repo: 'o/r', nowMs: NOW }, gh);
  assert.equal(result.runs.length, 0);
  assert.equal(result.errors[0].scope, 'baseline-completed');
  assert.equal(result.errors[0].detail, 'run-list-invalid-json');
});

test('fetchBaselineRuns reports a failed listing', () => {
  const gh = makeGh([{ ok: false, error: 'gh: HTTP 500' }]);
  const result = fetchBaselineRuns({ repo: 'o/r', nowMs: NOW }, gh);
  assert.equal(result.runs.length, 0);
  assert.equal(result.errors[0].scope, 'baseline-completed');
});

// ── computeBaselines ──────────────────────────────────────────────────

test('computeBaselines requires the minimum sample count per workflow', () => {
  const four = completedBaselineRuns(4).map(() => ({
    workflow: 'CI',
    durationSeconds: 300,
  }));
  const five = completedBaselineRuns(5).map(() => ({
    workflow: 'CI',
    durationSeconds: 300,
  }));
  assert.deepEqual(computeBaselines(four, { minSamples: 5 }), {});
  const baselines = computeBaselines(five, { minSamples: 5 });
  assert.equal(baselines.CI.samples, 5);
  assert.equal(baselines.CI.p95Seconds, 300);
});

test('computeBaselines computes the nearest-rank p95 per workflow', () => {
  const durations = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
  const runs = durations.map((durationSeconds, i) => ({
    workflow: i < 5 ? 'A' : 'B',
    durationSeconds,
  }));
  const baselines = computeBaselines(runs, { minSamples: 5 });
  // A gets [100..500] → rank ceil(0.95*5)=5 → 500; B gets [600..1000] → 1000.
  assert.equal(baselines.A.p95Seconds, 500);
  assert.equal(baselines.B.p95Seconds, 1000);
  assert.equal(baselines.C, undefined);
});

// ── classifyHungRuns ──────────────────────────────────────────────────

test('a queued run past the threshold is hung; at exactly the threshold it is not', () => {
  const thresholds = { queueThresholdSeconds: 900 };
  const over = classifyHungRuns({
    queued: [
      {
        runId: 1,
        workflow: 'CI',
        event: 'push',
        url: 'u',
        createdAtMs: NOW - 901_000,
      },
    ],
    inProgress: [],
    baselines: {},
    nowMs: NOW,
    ...thresholds,
  });
  assert.equal(over.hung.length, 1);
  assert.equal(over.hung[0].reason, 'queued');
  assert.equal(over.hung[0].ageSeconds, 901);

  const atBoundary = classifyHungRuns({
    queued: [
      {
        runId: 1,
        workflow: 'CI',
        event: 'push',
        url: 'u',
        createdAtMs: NOW - 900_000,
      },
    ],
    inProgress: [],
    baselines: {},
    nowMs: NOW,
    ...thresholds,
  });
  assert.equal(atBoundary.hung.length, 0);
});

test('an in_progress run past 2x p95 is hung with its baseline recorded', () => {
  const result = classifyHungRuns({
    queued: [],
    inProgress: [
      {
        runId: 2,
        workflow: 'CI',
        event: 'push',
        url: 'u',
        startedAtMs: NOW - 2000_000,
        createdAtMs: NOW - 2000_000,
      },
    ],
    baselines: { CI: { p95Seconds: 300, samples: 10 } },
    nowMs: NOW,
  });
  assert.equal(result.hung.length, 1);
  assert.equal(result.hung[0].reason, 'in_progress');
  assert.equal(result.hung[0].thresholdSeconds, 600);
  assert.equal(result.hung[0].baselineP95Seconds, 300);
});

test('the in_progress floor wins when the p95 multiple is lower', () => {
  const result = classifyHungRuns({
    queued: [],
    inProgress: [
      {
        runId: 2,
        workflow: 'CI',
        event: 'push',
        url: 'u',
        startedAtMs: NOW - 700_000,
        createdAtMs: NOW - 700_000,
      },
    ],
    baselines: { CI: { p95Seconds: 60, samples: 10 } },
    nowMs: NOW,
  });
  assert.equal(result.hung.length, 1);
  assert.equal(result.hung[0].thresholdSeconds, 600);
});

test('an in_progress run below the threshold is not hung', () => {
  const result = classifyHungRuns({
    queued: [],
    inProgress: [
      {
        runId: 2,
        workflow: 'CI',
        event: 'push',
        url: 'u',
        startedAtMs: NOW - 500_000,
        createdAtMs: NOW - 500_000,
      },
    ],
    baselines: { CI: { p95Seconds: 300, samples: 10 } },
    nowMs: NOW,
  });
  assert.equal(result.hung.length, 0);
  assert.equal(result.withoutBaseline, 0);
});

test('an in_progress run without a trusted baseline is counted, not judged', () => {
  const result = classifyHungRuns({
    queued: [],
    inProgress: [
      {
        runId: 2,
        workflow: 'New',
        event: 'push',
        url: 'u',
        startedAtMs: NOW - 999_000,
        createdAtMs: NOW - 999_000,
      },
    ],
    baselines: { CI: { p95Seconds: 300, samples: 10 } },
    nowMs: NOW,
  });
  assert.equal(result.hung.length, 0);
  assert.equal(result.withoutBaseline, 1);
});

test('runs with unparsable timestamps are counted as skipped, not dropped', () => {
  const result = classifyHungRuns({
    queued: [
      { runId: 1, workflow: 'CI', event: 'push', url: 'u', createdAtMs: NaN },
    ],
    inProgress: [
      {
        runId: 2,
        workflow: 'CI',
        event: 'push',
        url: 'u',
        startedAtMs: NaN,
        createdAtMs: NaN,
      },
    ],
    baselines: { CI: { p95Seconds: 300, samples: 10 } },
    nowMs: NOW,
  });
  assert.equal(result.hung.length, 0);
  assert.equal(result.skippedMalformed, 2);
});

// ── alert filing ──────────────────────────────────────────────────────

test('findOpenAlertIssue matches only the monitor-authored alert title', () => {
  const gh = makeGh([{ ok: true, stdout: '[]' }]);
  findOpenAlertIssue('o/r', gh);
  const searchArg = gh.calls[0][gh.calls[0].indexOf('--search') + 1];
  // A generic "Hung runners" phrase would let the dedup comment and the
  // recovery close mutate operator-filed issues that happen to match.
  assert.equal(searchArg, `in:title "${ALERT_TITLE}"`);
});

function detectionFixture() {
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date(NOW).toISOString(),
    repo: 'o/r',
    thresholds: {
      queueThresholdSeconds: 900,
      progressP95Multiplier: 2,
      progressMinSeconds: 600,
    },
    hung: [
      {
        runId: 5,
        workflow: 'CI',
        event: 'push',
        url: 'https://github.com/o/r/actions/runs/5',
        reason: 'queued',
        ageSeconds: 1200,
        thresholdSeconds: 900,
      },
    ],
    withoutBaseline: 0,
    errors: [],
  };
}

test('fileHungRunnerAlert comments on the existing dedup issue instead of creating one', () => {
  const gh = makeGh([
    {
      ok: true,
      stdout: JSON.stringify([
        { number: 77, url: 'https://github.com/o/r/issues/77' },
      ]),
    },
    { ok: true, stdout: '' },
  ]);
  const result = fileHungRunnerAlert({
    repo: 'o/r',
    detection: detectionFixture(),
    labels: 'auto-fix',
    ghRunner: gh,
  });
  assert.equal(result.action, 'commented');
  assert.equal(result.issue.number, 77);
  assert.equal(gh.calls.length, 2);
  assert.equal(gh.calls[1][0], 'issue');
  assert.equal(gh.calls[1][1], 'comment');
  assert.ok(gh.calls[1].join(' ').includes('## Recurrence at'));
});

test('fileHungRunnerAlert creates the dedup issue when none is open', () => {
  const gh = makeGh([
    { ok: true, stdout: '[]' },
    { ok: true, stdout: 'https://github.com/o/r/issues/99\n' },
  ]);
  const result = fileHungRunnerAlert({
    repo: 'o/r',
    detection: detectionFixture(),
    labels: 'auto-fix,needs-review',
    ghRunner: gh,
  });
  assert.equal(result.action, 'created');
  assert.equal(result.issue.number, '99');
  const createArgs = gh.calls[1];
  assert.equal(createArgs[1], 'create');
  assert.ok(createArgs.includes(ALERT_TITLE));
  assert.ok(createArgs.includes('auto-fix,needs-review'));
});

test('fileHungRunnerAlert dry-run issues no mutations', () => {
  const gh = makeGh([{ ok: true, stdout: '[]' }]);
  const result = fileHungRunnerAlert({
    repo: 'o/r',
    detection: detectionFixture(),
    dryRun: true,
    labels: 'auto-fix',
    ghRunner: gh,
  });
  assert.equal(result.action, 'dry-run-create');
  assert.equal(gh.calls.length, 1);
});

test('fileHungRunnerAlert records a failed create instead of reporting success', () => {
  const gh = makeGh([
    { ok: true, stdout: '[]' },
    { ok: false, error: 'gh: HTTP 403' },
  ]);
  const result = fileHungRunnerAlert({
    repo: 'o/r',
    detection: detectionFixture(),
    labels: 'auto-fix',
    ghRunner: gh,
  });
  assert.equal(result.action, 'error');
  assert.match(result.error, /403/);
});

test('buildAlertBody lists hung runs, thresholds, and the manual cancel hint', () => {
  const body = buildAlertBody(
    detectionFixture(),
    'https://github.com/o/r/actions/runs/1',
  );
  assert.ok(body.includes('actions/runs/5'));
  assert.ok(body.includes('queued'));
  assert.ok(body.includes('15m00s'));
  assert.ok(body.includes('gh run cancel'));
});

// ── cancellation ──────────────────────────────────────────────────────

test('cancelHungRun maps 202, 409, and other outcomes', () => {
  const ok = cancelHungRun(
    { repo: 'o/r', runId: 5 },
    makeGh([{ ok: true, stdout: '' }]),
  );
  assert.equal(ok.action, 'cancel-requested');

  const conflict = cancelHungRun(
    { repo: 'o/r', runId: 5 },
    makeGh([{ ok: false, error: 'gh: HTTP 409 Conflict' }]),
  );
  assert.equal(conflict.action, 'already-terminal');

  const failed = cancelHungRun(
    { repo: 'o/r', runId: 5 },
    makeGh([{ ok: false, error: 'gh: HTTP 403' }]),
  );
  assert.equal(failed.action, 'failed');
});

// ── end-to-end orchestration ──────────────────────────────────────────

function fullScanReplies({
  hungQueued = false,
  hungInProgress = false,
  baselineCount = 5,
} = {}) {
  const completed = completedBaselineRuns(baselineCount);
  const queuedRun = ghRun({
    databaseId: 3001,
    status: 'queued',
    createdAt: new Date(NOW - (hungQueued ? 1200_000 : 300_000)).toISOString(),
    updatedAt: new Date(NOW - (hungQueued ? 1200_000 : 300_000)).toISOString(),
  });
  const inProgressRun = ghRun({
    databaseId: 3002,
    status: 'in_progress',
    startedAt: new Date(
      NOW - (hungInProgress ? 2000_000 : 300_000),
    ).toISOString(),
    createdAt: new Date(
      NOW - (hungInProgress ? 2100_000 : 400_000),
    ).toISOString(),
    updatedAt: new Date(
      NOW - (hungInProgress ? 2000_000 : 300_000),
    ).toISOString(),
  });
  return [
    { ok: true, stdout: runListStdout([queuedRun]) },
    { ok: true, stdout: runListStdout([inProgressRun]) },
    { ok: true, stdout: runListStdout(completed) },
  ];
}

test('detectHungRunners detects a hung queued run and files the alert issue', () => {
  const gh = makeGh([
    ...fullScanReplies({ hungQueued: true }),
    { ok: true, stdout: '[]' },
    { ok: true, stdout: 'https://github.com/o/r/issues/120\n' },
  ]);
  const result = detectHungRunners(
    { repo: 'o/r', nowMs: NOW, labels: 'auto-fix,needs-review' },
    gh,
  );
  assert.equal(result.error, null);
  assert.equal(result.summary.schemaVersion, SCHEMA_VERSION);
  assert.equal(result.summary.hung.length, 1);
  assert.equal(result.summary.hung[0].reason, 'queued');
  assert.equal(result.summary.alert.action, 'created');
  assert.equal(result.summary.alert.issue.number, '120');
  assert.deepEqual(result.summary.cancelled, []);
  assert.equal(
    compactSummary(result.summary),
    'hung=1 queued=1 in_progress=0 without_baseline=0 skipped_malformed=0 alert=created#120',
  );
});

test('detectHungRunners detects an in_progress run past 2x p95 and counts without-baseline runs', () => {
  const gh = makeGh([
    ...fullScanReplies({ hungInProgress: true, baselineCount: 5 }),
    { ok: true, stdout: '[]' },
    { ok: true, stdout: 'https://github.com/o/r/issues/121\n' },
  ]);
  const result = detectHungRunners({ repo: 'o/r', nowMs: NOW }, gh);
  assert.equal(result.summary.hung.length, 1);
  assert.equal(result.summary.hung[0].reason, 'in_progress');
  assert.equal(result.summary.hung[0].baselineP95Seconds, 300);
});

test('detectHungRunners files no alert when nothing is hung', () => {
  const gh = makeGh([...fullScanReplies(), { ok: true, stdout: '[]' }]);
  const result = detectHungRunners({ repo: 'o/r', nowMs: NOW }, gh);
  assert.equal(result.error, null);
  assert.equal(result.summary.hung.length, 0);
  assert.equal(result.summary.alert.action, 'none');
  // A healthy scan still checks for an open incident to recover, but
  // files nothing when none exists.
  assert.equal(result.summary.recovery.action, 'none');
  assert.equal(gh.calls.length, 4);
});

test('detectHungRunners fails the run when the alert cannot be filed', () => {
  const gh = makeGh([
    ...fullScanReplies({ hungQueued: true }),
    { ok: true, stdout: '[]' },
    { ok: false, error: 'gh: HTTP 403' },
  ]);
  const result = detectHungRunners({ repo: 'o/r', nowMs: NOW }, gh);
  assert.equal(result.error, 'alert-failed');
  assert.equal(result.summary.alert.action, 'error');
});

test('detectHungRunners fails the run when a requested cancellation fails', () => {
  const gh = makeGh([
    ...fullScanReplies({ hungQueued: true }),
    { ok: true, stdout: '[]' },
    { ok: true, stdout: 'https://github.com/o/r/issues/150\n' },
    { ok: false, error: 'gh: HTTP 403' },
  ]);
  const result = detectHungRunners(
    { repo: 'o/r', nowMs: NOW, cancel: true },
    gh,
  );
  assert.equal(result.error, 'cancel-failed');
  assert.equal(result.summary.cancelled[0].action, 'failed');
});

test('detectHungRunners closes the open incident on a healthy scan', () => {
  const gh = makeGh([
    ...fullScanReplies(),
    {
      ok: true,
      stdout: JSON.stringify([
        { number: 77, url: 'https://github.com/o/r/issues/77' },
      ]),
    },
    { ok: true, stdout: '' },
    { ok: true, stdout: '' },
  ]);
  const result = detectHungRunners({ repo: 'o/r', nowMs: NOW }, gh);
  assert.equal(result.error, null);
  assert.equal(result.summary.hung.length, 0);
  assert.equal(result.summary.recovery.action, 'closed');
  assert.equal(result.summary.recovery.issue.number, 77);
  assert.equal(gh.calls[3][1], 'list');
  assert.equal(gh.calls[4][1], 'comment');
  assert.ok(gh.calls[4].join(' ').includes('## Recovered at'));
  assert.equal(gh.calls[5][1], 'close');
  assert.equal(
    compactSummary(result.summary),
    'hung=0 queued=0 in_progress=0 without_baseline=0 skipped_malformed=0 alert=none recovery=closed#77',
  );
});

test('a failed recovery close fails the run instead of passing silently', () => {
  const gh = makeGh([
    ...fullScanReplies(),
    {
      ok: true,
      stdout: JSON.stringify([
        { number: 77, url: 'https://github.com/o/r/issues/77' },
      ]),
    },
    { ok: false, error: 'gh: HTTP 403' },
  ]);
  const result = detectHungRunners({ repo: 'o/r', nowMs: NOW }, gh);
  assert.equal(result.error, 'recovery-failed');
  assert.equal(result.summary.recovery.action, 'error');
  assert.ok(result.summary.errors.some((e) => e.scope === 'alert-recovery'));
});

test('recovery is skipped when the baseline listing failed', () => {
  const gh = makeGh([
    { ok: true, stdout: runListStdout([]) },
    {
      ok: true,
      stdout: runListStdout([
        ghRun({
          databaseId: 5001,
          status: 'in_progress',
          startedAt: new Date(NOW - 3600_000).toISOString(),
        }),
      ]),
    },
    { ok: false, error: 'gh: HTTP 500' },
  ]);
  const result = detectHungRunners({ repo: 'o/r', nowMs: NOW }, gh);
  // hung=0 only because the failed baseline left the in-progress run
  // unjudged — closing the incident here would retire a live hang.
  assert.equal(result.error, null);
  assert.equal(result.summary.recovery.action, 'skipped');
  assert.equal(gh.calls.length, 3);
});

test('recovery is skipped while in-progress runs lack a trusted baseline', () => {
  const unbaselined = ghRun({
    databaseId: 5002,
    workflowName: 'New',
    status: 'in_progress',
    startedAt: new Date(NOW - 300_000).toISOString(),
  });
  const gh = makeGh([
    { ok: true, stdout: runListStdout([]) },
    { ok: true, stdout: runListStdout([unbaselined]) },
    { ok: true, stdout: runListStdout(completedBaselineRuns(5)) },
  ]);
  const result = detectHungRunners({ repo: 'o/r', nowMs: NOW }, gh);
  assert.equal(result.error, null);
  assert.equal(result.summary.withoutBaseline, 1);
  assert.equal(result.summary.recovery.action, 'skipped');
  assert.equal(gh.calls.length, 3);
});

test('detectHungRunners fails visibly when any active listing fails', () => {
  const gh = makeGh([
    { ok: false, error: 'gh: HTTP 502' },
    {
      ok: true,
      stdout: runListStdout([ghRun({ databaseId: 31, status: 'in_progress' })]),
    },
  ]);
  const result = detectHungRunners({ repo: 'o/r', nowMs: NOW }, gh);
  // A scan missing one status class is blind to hangs confined to it, so
  // even a fully healthy in_progress listing cannot make the scan green.
  assert.equal(result.error, 'active-list-failed');
  assert.deepEqual(result.summary.hung, []);
  assert.equal(result.summary.alert.action, 'none');
});

test('detectHungRunners degrades to queued-only detection when the baseline listing fails', () => {
  const queuedHung = ghRun({
    databaseId: 4001,
    status: 'queued',
    createdAt: new Date(NOW - 2000_000).toISOString(),
    updatedAt: new Date(NOW - 2000_000).toISOString(),
  });
  const gh = makeGh([
    { ok: true, stdout: runListStdout([queuedHung]) },
    {
      ok: true,
      stdout: runListStdout([
        ghRun({
          databaseId: 4002,
          status: 'in_progress',
          startedAt: new Date(NOW - 5000_000).toISOString(),
        }),
      ]),
    },
    { ok: false, error: 'gh: HTTP 500' },
    { ok: true, stdout: '[]' },
    { ok: true, stdout: 'https://github.com/o/r/issues/130\n' },
  ]);
  const result = detectHungRunners({ repo: 'o/r', nowMs: NOW }, gh);
  assert.equal(result.error, null);
  assert.equal(result.summary.hung.length, 1);
  assert.equal(result.summary.hung[0].reason, 'queued');
  assert.equal(result.summary.withoutBaseline, 1);
  assert.ok(
    result.summary.errors.some((e) => e.scope === 'baseline-completed'),
  );
});

test('detectHungRunners requests cancellation for every hung run only under --cancel', () => {
  const gh = makeGh([
    ...fullScanReplies({ hungQueued: true }),
    { ok: true, stdout: '[]' },
    { ok: true, stdout: 'https://github.com/o/r/issues/140\n' },
    { ok: true, stdout: '' },
  ]);
  const result = detectHungRunners(
    { repo: 'o/r', nowMs: NOW, cancel: true },
    gh,
  );
  assert.equal(result.summary.cancelled.length, 1);
  assert.equal(result.summary.cancelled[0].action, 'cancel-requested');
  const cancelCall = gh.calls[gh.calls.length - 1];
  assert.ok(cancelCall.includes('repos/o/r/actions/runs/3001/cancel'));

  const ghNoCancel = makeGh([
    ...fullScanReplies({ hungQueued: true }),
    { ok: true, stdout: '[]' },
    { ok: true, stdout: 'https://github.com/o/r/issues/141\n' },
  ]);
  const noCancel = detectHungRunners({ repo: 'o/r', nowMs: NOW }, ghNoCancel);
  assert.equal(noCancel.summary.cancelled.length, 0);
  assert.equal(
    ghNoCancel.calls.filter((args) => args.includes('cancel')).length,
    0,
  );
});

test('detectHungRunners excludes the current run from both listings', () => {
  const gh = makeGh([
    {
      ok: true,
      stdout: runListStdout([
        ghRun({
          databaseId: 555,
          status: 'queued',
          createdAt: new Date(NOW - 2000_000).toISOString(),
        }),
      ]),
    },
    { ok: true, stdout: '[]' },
    { ok: true, stdout: runListStdout(completedBaselineRuns(5)) },
  ]);
  const result = detectHungRunners(
    { repo: 'o/r', excludeRunId: 555, nowMs: NOW },
    gh,
  );
  assert.equal(result.summary.hung.length, 0);
});

// ── workflow wiring (MON-E07 contract: detection must be scheduled) ──

test('monitor-hung-runners.yml wires the script on a schedule with a manual-only cancel override', () => {
  const yamlPath = path.join(__dirname, '..', '..', 'monitor-hung-runners.yml');
  const yaml = fs.readFileSync(yamlPath, 'utf8');

  // Scheduled + dispatch triggers
  assert.match(yaml, /schedule:/);
  assert.match(yaml, /cron: '11,41 \* \* \* \*'/);
  assert.match(yaml, /workflow_dispatch:/);

  // The script is invoked with repo, self-exclusion, and threshold inputs
  assert.match(
    yaml,
    /node \.github\/workflows\/scripts\/detect-hung-runners\.cjs/,
  );
  assert.match(yaml, /--exclude-run-id/);
  assert.match(yaml, /--queue-threshold-seconds/);
  assert.match(yaml, /--progress-p95-multiplier/);
  assert.match(yaml, /--progress-min-seconds/);

  // Cancellation is a manual dispatch override: the only --cancel literal
  // is the cancel_flag assignment guarded by the dispatch-only input, and
  // the node invocation consumes the variable, never the literal.
  assert.match(yaml, /cancel_hung_runs/);
  assert.match(yaml, /default: false/);
  assert.equal((yaml.match(/--cancel/g) || []).length, 1);
  assert.match(
    yaml,
    /CANCEL_HUNG_RUNS: \$\{\{ github\.event\.inputs\.cancel_hung_runs \|\| 'false' \}\}/,
  );
  assert.match(yaml, /if \[ "\$CANCEL_HUNG_RUNS" = "true" \]; then/);
  assert.match(yaml, /cancel_flag="--cancel"/);
  assert.match(yaml, /\$cancel_flag \\/);

  // Dispatch inputs reach the shell through env:, never as textual ${{ }}
  // substitution inside the run script (a script-injection sink).
  const runBlock = yaml.slice(yaml.indexOf('run: |'));
  assert.doesNotMatch(runBlock, /github\.event\.inputs/);

  // Fleet back-pressure gate protects the schedule
  assert.match(yaml, /fleet-back-pressure/);
  assert.match(yaml, /needs\.fleet-gate\.outputs\.skip/);
});
