/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';

// Structural pin for the stacked scheduled-run gate (WHO-I09). The unit
// tests in skip-stale-scheduled-run.test.cjs cover decideSkip and the
// CLI, but nothing else fails if the gate job is deleted from the
// workflow, if collect-runs stops consulting its skip output, or if
// report-failure stops watching the gate job — each of which silently
// restores the stacked-run defect (or hides gate failures) with the
// rest of the suite green.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const WORKFLOW = path.resolve(__dirname, '../../workflow-health-optimize.yml');

function loadWorkflow() {
  return yaml.load(fs.readFileSync(WORKFLOW, 'utf8'));
}

test('stacked-run-gate job exists and exports the skip output', () => {
  const gate = loadWorkflow().jobs['stacked-run-gate'];
  assert.ok(gate, 'stacked-run-gate job must exist');
  assert.match(
    String(gate.outputs?.skip ?? ''),
    /^\$\{\{ steps\.\w+\.outputs\.skip \}\}$/,
    'stacked-run-gate outputs.skip must come from a step output',
  );
  const checkStep = (gate.steps ?? []).find((step) =>
    /skip-stale-scheduled-run\.cjs/.test(step.run ?? ''),
  );
  assert.ok(
    checkStep,
    'stacked-run-gate must invoke skip-stale-scheduled-run.cjs',
  );
});

test('collect-runs is gated on the stacked-run-gate skip output', () => {
  const collect = loadWorkflow().jobs['collect-runs'];
  assert.ok(collect, 'collect-runs job must exist');
  assert.ok(
    (collect.needs ?? []).includes('stacked-run-gate'),
    'collect-runs must depend on stacked-run-gate',
  );
  assert.match(
    String(collect.if ?? ''),
    /needs\.stacked-run-gate\.outputs\.skip != 'true'/,
    "collect-runs must skip when stacked-run-gate outputs skip == 'true'",
  );
});

test('report-failure sees a stacked-run-gate failure', () => {
  const report = loadWorkflow().jobs['report-failure'];
  assert.ok(report, 'report-failure job must exist');
  assert.ok(
    (report.needs ?? []).includes('stacked-run-gate'),
    'report-failure must depend on stacked-run-gate so its failure ' +
      'result is visible',
  );
  assert.match(
    String(report.if ?? ''),
    /needs\.stacked-run-gate\.result != 'success' && needs\.stacked-run-gate\.result != 'skipped'/,
    'report-failure must fire when stacked-run-gate itself fails',
  );
});
