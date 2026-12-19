/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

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

test('the workflow serializes cursor initialization and advancement by ref', () => {
  const workflow = yaml.load(readWorkflow());
  assert.equal(
    workflow.concurrency.group,
    '${{ github.workflow }}-${{ github.ref }}',
  );
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
});

test('structured findings must cite at least one file for ledger scoping', () => {
  const workflow = yaml.load(readWorkflow());
  const audit = workflow.jobs['audit-fix'].steps.find(
    ({ id }) => id === 'claude_run',
  );
  const properties = JSON.parse(audit.with['json-schema']).properties;
  for (const name of ['fixed_findings', 'manual_findings']) {
    const { required, properties: fields } = properties[name].items;
    assert.ok(required.includes('files'));
    assert.ok(required.includes('summary'));
    assert.ok(required.includes('details'));
    assert.equal(fields.files.minItems, 1);
  }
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
    /AUDIT_CHANGED_FILES: \$\{\{ steps\.scope\.outputs\.changed_files \}\}/,
  );
  assert.match(
    workflow,
    /!cancelled\(\) && steps\.detect_manual_findings\.outcome/,
  );
});
