#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
// WHO-I09: skip a scheduled run that queued behind a still-active previous
// run of the same workflow. The concurrency group serializes same-ref runs
// with cancel-in-progress: false, so a run slower than the hourly gap makes
// the next hourly fire wait, then analyze a stale "past hour" window. The
// in-flight run is never cancelled — only the stacked newcomer is skipped.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

// gh run statuses that mean "not finished yet" at gate time.
const ACTIVE_STATUSES = new Set([
  'queued',
  'in_progress',
  'waiting',
  'pending',
  'requested',
]);

function getArg(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  return process.argv[index + 1] ?? '';
}

function appendOutput(outputPath, key, value) {
  const delimiter = `EOF-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.appendFileSync(
    outputPath,
    `${key}<<${delimiter}\n${String(value ?? '')}\n${delimiter}\n`,
  );
}

function runGh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Pure skip decision. `runs` is the `gh run list --json` payload for the
 * workflow (newest first is fine; ordering is recomputed here).
 *
 * Skip when the newest other run on the same branch that existed at this
 * run's fire time (createdAt <= self.createdAt) was either still unfinished
 * at gate time or finished after this run was created — exactly "this run
 * queued behind it" under a ref-scoped concurrency group. Every ambiguous
 * case (missing self, unparsable timestamps, no previous run) fails open:
 * skip=false, the run proceeds.
 */
function decideSkip({ event, runId, runs }) {
  if (event !== 'schedule') {
    return {
      skip: false,
      reason: `event ${event || 'unknown'} is not scheduled`,
    };
  }

  const numericRunId = Number(runId);
  const listedRuns = Array.isArray(runs) ? runs : [];
  const self = listedRuns.find(
    (run) => Number(run.databaseId) === numericRunId,
  );
  if (!self) {
    return { skip: false, reason: 'own run not listed; failing open' };
  }

  const selfCreated = Date.parse(self.createdAt);
  if (!Number.isFinite(selfCreated)) {
    return { skip: false, reason: 'own createdAt unparsable; failing open' };
  }

  const previous = listedRuns
    .filter((run) => Number(run.databaseId) !== numericRunId)
    .filter(
      (run) => String(run.headBranch || '') === String(self.headBranch || ''),
    )
    .map((run) => ({
      run,
      created: Date.parse(run.createdAt),
      updated: Date.parse(run.updatedAt),
    }))
    .filter(({ created }) => Number.isFinite(created) && created <= selfCreated)
    .sort(
      (a, b) =>
        b.created - a.created ||
        Number(b.run.databaseId) - Number(a.run.databaseId),
    )[0];

  if (!previous) {
    return { skip: false, reason: 'no previous same-branch run at fire time' };
  }

  if (ACTIVE_STATUSES.has(String(previous.run.status || '').toLowerCase())) {
    return {
      skip: true,
      reason: `previous run #${previous.run.databaseId} still ${previous.run.status} at gate time`,
    };
  }

  if (Number.isFinite(previous.updated) && previous.updated > selfCreated) {
    return {
      skip: true,
      reason: `previous run #${previous.run.databaseId} finished after this run was created (queued behind it)`,
    };
  }

  return {
    skip: false,
    reason: `previous run #${previous.run.databaseId} completed before fire time`,
  };
}

function main() {
  const repo = getArg('--repo') || process.env.GITHUB_REPOSITORY;
  const workflow = getArg('--workflow') || '';
  const event = getArg('--event') || process.env.GITHUB_EVENT_NAME || '';
  const runId = getArg('--run-id') || process.env.GITHUB_RUN_ID || '';
  const outputPath =
    getArg('--github-output') || process.env.GITHUB_OUTPUT || '';

  let result;
  try {
    if (!repo || !workflow) {
      throw new Error('--repo and --workflow are required');
    }
    // Dispatch and other non-schedule events never skip — and never pay for
    // an API call.
    if (event === 'schedule') {
      const stdout = runGh([
        'run',
        'list',
        '--repo',
        repo,
        '--workflow',
        workflow,
        '--limit',
        '30',
        '--json',
        'databaseId,event,status,createdAt,updatedAt,headBranch',
      ]);
      const runs = JSON.parse(String(stdout || '').trim());
      if (!Array.isArray(runs)) {
        throw new Error('gh run list payload is not an array');
      }
      result = decideSkip({ event, runId, runs });
    } else {
      result = decideSkip({ event, runId, runs: [] });
    }
  } catch (error) {
    // Fail open: any API/parse error means "proceed with the run".
    result = {
      skip: false,
      reason: `detection failed (${error && error.message ? error.message : error}); failing open`,
    };
  }

  console.log(`stacked-run-gate: skip=${result.skip} (${result.reason})`);
  if (outputPath) {
    appendOutput(outputPath, 'skip', String(result.skip));
    appendOutput(outputPath, 'reason', result.reason);
  }
  return result;
}

module.exports = { ACTIVE_STATUSES, decideSkip, main };

if (require.main === module) {
  main();
}
