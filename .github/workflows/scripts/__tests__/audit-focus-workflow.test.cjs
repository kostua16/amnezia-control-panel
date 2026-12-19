/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflowPath = path.join(__dirname, '..', '..', 'audit-fix.yml');

function readWorkflow() {
  return fs.readFileSync(workflowPath, 'utf8');
}

test('cursor advances only after a completed audit', () => {
  const workflow = readWorkflow();
  assert.match(workflow, /audit-cursor\.cjs read/);
  assert.match(workflow, /audit-cursor\.cjs advance/);
  assert.match(workflow, /outputs\.advance_cursor == 'true'/);
  assert.match(workflow, /\/gsd-audit-fix/);
});

test('scope checks bracket classification, ledger append, and gate', () => {
  const workflow = readWorkflow();
  const steps = [
    'Validate audit focus changes',
    'Classify audit fix lane',
    'Update findings ledger',
    'Validate (CI-matching gate)',
    'Recheck scope before push',
    'commit-and-push',
  ];
  assert.deepEqual(
    steps.map((step) => workflow.indexOf(step)).sort((a, b) => a - b),
    steps.map((step) => workflow.indexOf(step)),
  );
  assert.ok(steps.every((step) => workflow.includes(step)));
  assert.match(workflow, /git restore --source=.*audit-backlog/);
  assert.match(
    workflow,
    /!cancelled\(\) && steps\.detect_manual_findings\.outcome/,
  );
});
