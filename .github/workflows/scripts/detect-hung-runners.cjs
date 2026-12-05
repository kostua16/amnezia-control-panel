#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';

// MON-E07: Hung-runner detection.
//
// Flags workflow runs that are stuck before or during execution:
//   - queued runs older than a threshold (default 900s) — the run never
//     got a runner;
//   - in_progress runs older than max(floor, multiplier x per-workflow
//     p95 duration) computed from a bounded window of completed runs —
//     the run wedged mid-execution well beyond its historical envelope.
//
// Findings are alerted through one deduplicated open issue so a fleet
// of hung runs surfaces as a single reliability incident. A scan with
// no findings posts a recovery note and closes that issue, so each
// episode maps to one incident lifecycle. Cancellation is deliberately
// opt-in (--cancel): the first landing only reports, it never kills
// legitimately long runs.
//
// Scope: only `queued` and `in_progress` runs are judged. Runs held in
// `waiting`, `pending`, `requested`, or `action_required` (environment
// approvals, concurrency queues) can legitimately sit far longer than
// the queued threshold and are out of scope for MON-E07.
//
// Usage:
//   detect-hung-runners.cjs --repo owner/repo [--exclude-run-id N]
//     [--queue-threshold-seconds 900] [--progress-p95-multiplier 2]
//     [--progress-min-seconds 600] [--min-baseline-samples 5]
//     [--baseline-window-hours 168] [--active-limit 100]
//     [--baseline-limit 300] [--run-url URL] [--cancel] [--dry-run]
//     [--policy-file path] [--github-output path]
//
// Exit codes: 0 when detection ran and its findings were delivered (no
// findings, findings, or a degraded baseline-only failure are all
// successful scans), 1 when an active listing failed, the alert could
// not be filed, a requested cancellation failed, or the recovery close
// of a previously open incident failed.

const { execFileSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const path = require('node:path');

const SCHEMA_VERSION = 1;
const ALERT_TITLE = '[github-runs-monitor] Hung runners detected';
const DEFAULT_QUEUE_THRESHOLD_SECONDS = 900;
const DEFAULT_PROGRESS_P95_MULTIPLIER = 2;
const DEFAULT_PROGRESS_MIN_SECONDS = 600;
const DEFAULT_MIN_BASELINE_SAMPLES = 5;
const DEFAULT_BASELINE_WINDOW_HOURS = 168;
const DEFAULT_ACTIVE_LIMIT = 100;
const DEFAULT_BASELINE_LIMIT = 300;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg
      .slice(2)
      .replace(/-([a-z])/g, (_, character) => character.toUpperCase());
    args[key] =
      argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  return args;
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function runGh(args) {
  try {
    return {
      ok: true,
      stdout: execFileSync('gh', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
      }),
    };
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      error:
        error instanceof Error
          ? String(error.stderr || error.message)
          : String(error),
    };
  }
}

function getManualLabels(policyFile) {
  const file =
    policyFile ||
    path.join(process.cwd(), '.github', 'workflows', 'policy.json');
  try {
    const policy = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
    const labels = policy?.auditSafe?.manualLabels;
    if (Array.isArray(labels) && labels.length > 0) return labels.join(',');
  } catch {
    // fall through to default
  }
  return 'auto-fix,needs-review';
}

function parseTimestampMs(value) {
  if (typeof value !== 'string' || value === '') return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function mapGhRun(run) {
  return {
    runId: Number(run.databaseId),
    workflow: String(run.workflowName || run.name || ''),
    event: String(run.event || ''),
    status: String(run.status || ''),
    conclusion: String(run.conclusion || ''),
    createdAtMs: parseTimestampMs(run.createdAt),
    startedAtMs: parseTimestampMs(run.startedAt),
    updatedAtMs: parseTimestampMs(run.updatedAt),
    url: String(run.url || ''),
  };
}

function ghRunListArgs({ repo, status, limit, created }) {
  const args = [
    'run',
    'list',
    '--repo',
    repo,
    '--status',
    status,
    '--limit',
    String(limit),
  ];
  // `created` pushes the window bound into the API (`--created since..`)
  // so --limit caps volume instead of truncating busy repos before rare
  // workflows can contribute baseline samples.
  if (created) {
    args.push('--created', created);
  }
  args.push(
    '--json',
    'databaseId,workflowName,event,status,conclusion,createdAt,startedAt,updatedAt,url',
  );
  return args;
}

// Malformed listing output must fail closed: an empty array here would
// read as a clean scan and the workflow would go green with nothing
// detected.
function parseRunList(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { runs: null, error: 'run-list-invalid-json' };
  }
  if (!Array.isArray(parsed)) {
    return { runs: null, error: 'run-list-not-an-array' };
  }
  return {
    runs: parsed.map(mapGhRun).filter((run) => Number.isFinite(run.runId)),
    error: null,
  };
}

function fetchActiveRuns(
  { repo, limit = DEFAULT_ACTIVE_LIMIT, excludeRunId },
  ghRunner = runGh,
) {
  const result = { queued: [], inProgress: [], errors: [] };
  for (const [status, key] of [
    ['queued', 'queued'],
    ['in_progress', 'inProgress'],
  ]) {
    const response = ghRunner(ghRunListArgs({ repo, status, limit }));
    if (!response.ok) {
      result.errors.push({
        scope: `active-${status}`,
        detail: response.error || 'gh run list failed',
      });
      continue;
    }
    const parsed = parseRunList(response.stdout);
    if (parsed.error) {
      result.errors.push({ scope: `active-${status}`, detail: parsed.error });
      continue;
    }
    result[key] = parsed.runs.filter(
      (run) => !excludeRunId || run.runId !== Number(excludeRunId),
    );
  }
  return result;
}

// Only success/failure conclusions feed the p95 baseline: cancelled and
// skipped runs complete near-instantly (or never start), which would drag
// the envelope down and flag healthy long runs as hung.
function fetchBaselineRuns(
  {
    repo,
    limit = DEFAULT_BASELINE_LIMIT,
    windowHours = DEFAULT_BASELINE_WINDOW_HOURS,
    excludeRunId,
    nowMs = Date.now(),
  },
  ghRunner = runGh,
) {
  const sinceMs = nowMs - windowHours * 3600_000;
  const response = ghRunner(
    ghRunListArgs({
      repo,
      status: 'completed',
      limit,
      created: `${new Date(sinceMs).toISOString()}..`,
    }),
  );
  if (!response.ok) {
    return {
      runs: [],
      errors: [
        {
          scope: 'baseline-completed',
          detail: response.error || 'gh run list failed',
        },
      ],
    };
  }
  const parsed = parseRunList(response.stdout);
  if (parsed.error) {
    return {
      runs: [],
      errors: [{ scope: 'baseline-completed', detail: parsed.error }],
    };
  }
  const runs = parsed.runs
    .filter((run) => !excludeRunId || run.runId !== Number(excludeRunId))
    .filter(
      (run) => run.conclusion === 'success' || run.conclusion === 'failure',
    )
    .filter((run) => run.updatedAtMs >= sinceMs)
    .filter(
      (run) =>
        Number.isFinite(run.startedAtMs) &&
        run.startedAtMs > 0 &&
        run.updatedAtMs > run.startedAtMs,
    )
    .map((run) => ({
      ...run,
      durationSeconds: Math.round((run.updatedAtMs - run.startedAtMs) / 1000),
    }));
  return { runs, errors: [] };
}

// Nearest-rank percentile: the smallest value whose cumulative share of
// samples meets the percentile. Deterministic and interpolation-free, so
// a threshold derived from it never sits between two observed durations.
function percentileNearestRank(values, percentile) {
  const usable = values
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  if (usable.length === 0) return null;
  const rank = Math.max(1, Math.ceil((percentile / 100) * usable.length));
  return usable[rank - 1];
}

function computeBaselines(
  runs,
  { minSamples = DEFAULT_MIN_BASELINE_SAMPLES } = {},
) {
  const byWorkflow = new Map();
  for (const run of runs) {
    if (!run.workflow) continue;
    if (!byWorkflow.has(run.workflow)) byWorkflow.set(run.workflow, []);
    byWorkflow.get(run.workflow).push(run.durationSeconds);
  }
  const baselines = {};
  for (const [workflow, durations] of byWorkflow) {
    if (durations.length < minSamples) continue;
    baselines[workflow] = {
      p95Seconds: percentileNearestRank(durations, 95),
      samples: durations.length,
    };
  }
  return baselines;
}

function classifyHungRuns({
  queued,
  inProgress,
  baselines,
  nowMs,
  queueThresholdSeconds = DEFAULT_QUEUE_THRESHOLD_SECONDS,
  progressP95Multiplier = DEFAULT_PROGRESS_P95_MULTIPLIER,
  progressMinSeconds = DEFAULT_PROGRESS_MIN_SECONDS,
}) {
  const hung = [];
  let withoutBaseline = 0;
  let skippedMalformed = 0;

  for (const run of queued) {
    if (!Number.isFinite(run.createdAtMs)) {
      // An unparsable createdAt makes the age NaN — neither hung nor
      // healthy. Count it so the dropped row stays visible.
      skippedMalformed += 1;
      continue;
    }
    const ageSeconds = Math.floor((nowMs - run.createdAtMs) / 1000);
    if (ageSeconds > queueThresholdSeconds) {
      hung.push({
        runId: run.runId,
        workflow: run.workflow,
        event: run.event,
        url: run.url,
        reason: 'queued',
        ageSeconds,
        thresholdSeconds: queueThresholdSeconds,
      });
    }
  }

  for (const run of inProgress) {
    const baseline = baselines[run.workflow];
    if (!baseline || !Number.isFinite(baseline.p95Seconds)) {
      // No trusted envelope for this workflow yet — unjudged, not healthy.
      withoutBaseline += 1;
      continue;
    }
    const startedMs = Number.isFinite(run.startedAtMs)
      ? run.startedAtMs
      : run.createdAtMs;
    if (!Number.isFinite(startedMs)) {
      skippedMalformed += 1;
      continue;
    }
    const ageSeconds = Math.floor((nowMs - startedMs) / 1000);
    const thresholdSeconds = Math.max(
      progressMinSeconds,
      Math.round(progressP95Multiplier * baseline.p95Seconds),
    );
    if (ageSeconds > thresholdSeconds) {
      hung.push({
        runId: run.runId,
        workflow: run.workflow,
        event: run.event,
        url: run.url,
        reason: 'in_progress',
        ageSeconds,
        thresholdSeconds,
        baselineP95Seconds: baseline.p95Seconds,
      });
    }
  }

  hung.sort((a, b) => b.ageSeconds - a.ageSeconds);
  return { hung, withoutBaseline, skippedMalformed };
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return 'N/A';
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes === 0) return `${rest}s`;
  return `${minutes}m${String(rest).padStart(2, '0')}s`;
}

function buildAlertBody(detection, runUrl) {
  const lines = [
    '## Hung runners detected (MON-E07)',
    '',
    `**Detected by:** ${runUrl || 'manual invocation'}`,
    `**Window thresholds:** queued > ${formatDuration(
      detection.thresholds.queueThresholdSeconds,
    )}; in_progress > max(${formatDuration(
      detection.thresholds.progressMinSeconds,
    )}, ${detection.thresholds.progressP95Multiplier}x per-workflow p95)`,
    '',
    '| Run | Workflow | Reason | Age | Threshold |',
    '| --- | -------- | ------ | --- | --------- |',
  ];
  for (const run of detection.hung) {
    lines.push(
      `| [#${run.runId}](${run.url}) | ${run.workflow} | ${run.reason.replace(
        '_',
        ' ',
      )} | ${formatDuration(run.ageSeconds)} | ${formatDuration(
        run.thresholdSeconds,
      )}${run.reason === 'in_progress' ? ` (p95 ${formatDuration(run.baselineP95Seconds)})` : ''} |`,
    );
  }
  lines.push(
    '',
    `Unjudged in-progress runs (no trusted baseline): ${detection.withoutBaseline}`,
    `Skipped runs (unparsable timestamps): ${detection.skippedMalformed || 0}`,
    '',
    'Cancellation is intentionally not automated. Review a run before cancelling it:',
    '`gh run cancel <run-id> -R ' + (detection.repo || '<repo>') + '`',
    '',
    '---',
    'Generated by monitor-hung-runners (MON-E07).',
  );
  return lines.join('\n');
}

// Dedup lookup for the single open alert issue: a fleet-wide hang
// surfaces as one incident, not one issue per run. The search keys on
// this monitor's exact title — a generic "Hung runners" phrase would
// also match operator-filed issues, and neither the dedup comment nor
// the recovery close may mutate an issue the monitor did not create.
function findOpenAlertIssue(repo, ghRunner = runGh) {
  const search = ghRunner([
    'issue',
    'list',
    '--repo',
    repo,
    '--state',
    'open',
    '--search',
    `in:title "${ALERT_TITLE}"`,
    '--json',
    'number,url',
    '--limit',
    '1',
  ]);
  if (!search.ok) {
    return { ok: false, error: search.error || 'gh issue list failed' };
  }
  try {
    const parsed = JSON.parse(search.stdout || '[]');
    if (Array.isArray(parsed) && parsed.length > 0) {
      return { ok: true, issue: parsed[0] };
    }
  } catch {
    // Malformed search output reads as "no open issue" — creation (or a
    // no-op recovery) proceeds on the safe side.
  }
  return { ok: true, issue: null };
}

function fileHungRunnerAlert({
  repo,
  detection,
  runUrl,
  dryRun,
  labels,
  ghRunner = runGh,
}) {
  const body = buildAlertBody(detection, runUrl);

  const search = findOpenAlertIssue(repo, ghRunner);
  if (!search.ok) {
    // Search failure must not suppress creation below; record and continue.
    detection.errors.push({
      scope: 'alert-search',
      detail: search.error,
    });
  } else if (search.issue) {
    if (dryRun) {
      return { action: 'dry-run-comment', issue: search.issue };
    }
    const comment = ghRunner([
      'issue',
      'comment',
      String(search.issue.number),
      '--repo',
      repo,
      '--body',
      `## Recurrence at ${detection.generatedAt}\n\n${body}`,
    ]);
    if (!comment.ok) {
      // Do not fall through to creation: the dedup issue exists, a second
      // one would split the incident history.
      return { action: 'error', error: comment.error };
    }
    return { action: 'commented', issue: search.issue };
  }

  if (dryRun) {
    return { action: 'dry-run-create' };
  }
  const create = ghRunner([
    'issue',
    'create',
    '--repo',
    repo,
    '--title',
    ALERT_TITLE,
    '--body',
    body,
    '--label',
    labels,
  ]);
  if (!create.ok) {
    return { action: 'error', error: create.error };
  }
  const match = String(create.stdout).match(/\/issues\/(\d+)/);
  return {
    action: 'created',
    issue: {
      number: match ? match[1] : 'unknown',
      url: String(create.stdout).trim(),
    },
  };
}

// A healthy scan closes the loop on the previous episode: post a
// recovery note and close the open dedup issue so the next incident
// starts a fresh thread instead of accreting comments on a stale one.
function closeRecoveredAlert({ repo, detection, dryRun, ghRunner = runGh }) {
  const search = findOpenAlertIssue(repo, ghRunner);
  if (!search.ok) {
    return { action: 'search-failed', error: search.error };
  }
  if (!search.issue) {
    return { action: 'none' };
  }
  if (dryRun) {
    return { action: 'dry-run-close', issue: search.issue };
  }
  const comment = ghRunner([
    'issue',
    'comment',
    String(search.issue.number),
    '--repo',
    repo,
    '--body',
    `## Recovered at ${detection.generatedAt}\n\nThis scan detected no hung runners; closing the incident.`,
  ]);
  if (!comment.ok) {
    return { action: 'error', error: comment.error };
  }
  const close = ghRunner([
    'issue',
    'close',
    String(search.issue.number),
    '--repo',
    repo,
    '--reason',
    'completed',
  ]);
  if (!close.ok) {
    return { action: 'error', error: close.error };
  }
  return { action: 'closed', issue: search.issue };
}

// A 409 from the cancel endpoint means the run already reached a terminal
// state (completed/cancelled) between detection and cancel — success, not
// a failure to clean up.
function cancelHungRun({ repo, runId }, ghRunner = runGh) {
  const response = ghRunner([
    'api',
    '--method',
    'POST',
    `repos/${repo}/actions/runs/${runId}/cancel`,
  ]);
  if (response.ok) {
    return { runId, action: 'cancel-requested' };
  }
  if (/409|Conflict/i.test(response.error || '')) {
    return { runId, action: 'already-terminal' };
  }
  return { runId, action: 'failed', error: response.error };
}

function detectHungRunners(options = {}, ghRunner = runGh) {
  const {
    repo,
    excludeRunId,
    queueThresholdSeconds = DEFAULT_QUEUE_THRESHOLD_SECONDS,
    progressP95Multiplier = DEFAULT_PROGRESS_P95_MULTIPLIER,
    progressMinSeconds = DEFAULT_PROGRESS_MIN_SECONDS,
    minBaselineSamples = DEFAULT_MIN_BASELINE_SAMPLES,
    baselineWindowHours = DEFAULT_BASELINE_WINDOW_HOURS,
    activeLimit = DEFAULT_ACTIVE_LIMIT,
    baselineLimit = DEFAULT_BASELINE_LIMIT,
    runUrl = '',
    cancel = false,
    dryRun = false,
    labels,
    nowMs = Date.now(),
  } = options;

  const errors = [];
  const active = fetchActiveRuns(
    { repo, limit: activeLimit, excludeRunId },
    ghRunner,
  );
  errors.push(...active.errors);
  // A scan missing either status class is blind to hangs confined to it,
  // so any active-listing failure is a failed scan — not a green one.
  if (active.errors.length > 0) {
    return {
      error: 'active-list-failed',
      summary: {
        schemaVersion: SCHEMA_VERSION,
        generatedAt: new Date(nowMs).toISOString(),
        repo,
        thresholds: {
          queueThresholdSeconds,
          progressP95Multiplier,
          progressMinSeconds,
        },
        hung: [],
        withoutBaseline: 0,
        skippedMalformed: 0,
        scanned: { queued: 0, inProgress: 0, baselineRuns: 0 },
        alert: { action: 'none' },
        cancelled: [],
        errors,
      },
    };
  }

  const baselineFetch = fetchBaselineRuns(
    {
      repo,
      limit: baselineLimit,
      windowHours: baselineWindowHours,
      excludeRunId,
      nowMs,
    },
    ghRunner,
  );
  errors.push(...baselineFetch.errors);
  const baselines = computeBaselines(baselineFetch.runs, {
    minBaselineSamples,
  });

  const { hung, withoutBaseline, skippedMalformed } = classifyHungRuns({
    queued: active.queued,
    inProgress: active.inProgress,
    baselines,
    nowMs,
    queueThresholdSeconds,
    progressP95Multiplier,
    progressMinSeconds,
  });

  const detection = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    repo,
    thresholds: {
      queueThresholdSeconds,
      progressP95Multiplier,
      progressMinSeconds,
    },
    baselineWindowHours,
    minBaselineSamples,
    hung,
    withoutBaseline,
    skippedMalformed,
    scanned: {
      queued: active.queued.length,
      inProgress: active.inProgress.length,
      baselineRuns: baselineFetch.runs.length,
    },
    baselines,
    alert: { action: 'none' },
    recovery: { action: 'none' },
    cancelled: [],
    errors,
  };

  if (hung.length > 0) {
    detection.alert = fileHungRunnerAlert({
      repo,
      detection,
      runUrl,
      dryRun,
      labels: labels || 'auto-fix,needs-review',
      ghRunner,
    });
    if (cancel && !dryRun) {
      detection.cancelled = hung.map((run) =>
        cancelHungRun({ repo, runId: run.runId }, ghRunner),
      );
    }
  } else {
    // "No findings" is only trustworthy when the scan judged every
    // active run: after a failed baseline listing every in-progress run
    // is unjudged (withoutBaseline), and rows with unparsable timestamps
    // were never classified — closing the incident on such a scan would
    // retire a hang that is still live.
    const scanJudgedEverything =
      baselineFetch.errors.length === 0 &&
      withoutBaseline === 0 &&
      skippedMalformed === 0;
    if (scanJudgedEverything) {
      detection.recovery = closeRecoveredAlert({
        repo,
        detection,
        dryRun,
        ghRunner,
      });
    } else {
      detection.recovery = { action: 'skipped' };
    }
    if (
      detection.recovery.action === 'error' ||
      detection.recovery.action === 'search-failed'
    ) {
      detection.errors.push({
        scope: 'alert-recovery',
        detail: detection.recovery.error || 'recovery close failed',
      });
    }
  }

  // The monitor's own delivery failures must fail the run: a green exit
  // with no alert filed — or with a recovered incident left open —
  // hides the very state it was meant to report.
  if (detection.alert.action === 'error') {
    return { error: 'alert-failed', summary: detection };
  }
  if (detection.cancelled.some((entry) => entry.action === 'failed')) {
    return { error: 'cancel-failed', summary: detection };
  }
  if (
    detection.recovery.action === 'error' ||
    detection.recovery.action === 'search-failed'
  ) {
    return { error: 'recovery-failed', summary: detection };
  }

  return { error: null, summary: detection };
}

function compactSummary(summary) {
  const queued = summary.hung.filter((r) => r.reason === 'queued').length;
  const inProgress = summary.hung.length - queued;
  const alert =
    summary.alert.action === 'created' && summary.alert.issue
      ? `created#${summary.alert.issue.number}`
      : summary.alert.action;
  const parts = [
    `hung=${summary.hung.length}`,
    `queued=${queued}`,
    `in_progress=${inProgress}`,
    `without_baseline=${summary.withoutBaseline}`,
    `skipped_malformed=${summary.skippedMalformed || 0}`,
    `alert=${alert}`,
  ];
  if (summary.recovery && summary.recovery.action === 'closed') {
    parts.push(`recovery=closed#${summary.recovery.issue.number}`);
  }
  return parts.join(' ');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const repo = args.repo || process.env.GITHUB_REPOSITORY;
  if (!repo) {
    process.stderr.write('Error: --repo is required\n');
    process.exit(1);
  }

  const result = detectHungRunners({
    repo,
    excludeRunId: args.excludeRunId,
    queueThresholdSeconds: positiveNumber(
      args.queueThresholdSeconds,
      DEFAULT_QUEUE_THRESHOLD_SECONDS,
    ),
    progressP95Multiplier: positiveNumber(
      args.progressP95Multiplier,
      DEFAULT_PROGRESS_P95_MULTIPLIER,
    ),
    progressMinSeconds: positiveNumber(
      args.progressMinSeconds,
      DEFAULT_PROGRESS_MIN_SECONDS,
    ),
    minBaselineSamples: positiveNumber(
      args.minBaselineSamples,
      DEFAULT_MIN_BASELINE_SAMPLES,
    ),
    baselineWindowHours: positiveNumber(
      args.baselineWindowHours,
      DEFAULT_BASELINE_WINDOW_HOURS,
    ),
    activeLimit: positiveNumber(args.activeLimit, DEFAULT_ACTIVE_LIMIT),
    baselineLimit: positiveNumber(args.baselineLimit, DEFAULT_BASELINE_LIMIT),
    runUrl: args.runUrl || '',
    cancel: args.cancel === 'true',
    dryRun: args.dryRun === 'true',
    labels: getManualLabels(args.policyFile),
  });

  for (const error of result.summary.errors) {
    process.stderr.write(`Warning: ${error.scope}: ${error.detail}\n`);
  }

  const summaryJson = `${JSON.stringify(result.summary, null, 2)}\n`;
  process.stdout.write(summaryJson);
  if (args.githubOutput) {
    appendFileSync(
      args.githubOutput,
      `summary=${compactSummary(result.summary)}\nhung_count=${result.summary.hung.length}\n`,
    );
  }

  if (result.error) {
    process.stderr.write(`Error: ${result.error}\n`);
    process.exit(1);
  }
}

module.exports = {
  SCHEMA_VERSION,
  ALERT_TITLE,
  DEFAULT_QUEUE_THRESHOLD_SECONDS,
  DEFAULT_PROGRESS_P95_MULTIPLIER,
  DEFAULT_PROGRESS_MIN_SECONDS,
  DEFAULT_MIN_BASELINE_SAMPLES,
  DEFAULT_BASELINE_WINDOW_HOURS,
  parseArgs,
  runGh,
  getManualLabels,
  percentileNearestRank,
  mapGhRun,
  fetchActiveRuns,
  fetchBaselineRuns,
  computeBaselines,
  classifyHungRuns,
  buildAlertBody,
  findOpenAlertIssue,
  fileHungRunnerAlert,
  closeRecoveredAlert,
  cancelHungRun,
  detectHungRunners,
  compactSummary,
};

if (require.main === module) {
  main();
}
