/* eslint-disable @typescript-eslint/no-require-imports */
// Label-taxonomy audit unit + wiring tests. See docs/workflow-e2e-scenarios.md
// (MNT-E05).
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'label-taxonomy-audit.cjs');

const {
  auditTaxonomy,
  collectLabelUsage,
  emitAnnotations,
  listRepoLabels,
  loadPolicyLabels,
  renderReport,
  resolveMaxItems,
} = require('../label-taxonomy-audit.cjs');

function tempPolicyFile(labels) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'label-taxonomy-'));
  const file = path.join(dir, 'policy.json');
  fs.writeFileSync(file, JSON.stringify({ labels }));
  return file;
}

// Emits one `gh` response per call, in order; records every call.
function fakeGh(responses) {
  const calls = [];
  const queue = [...responses];
  return {
    calls,
    run(args) {
      calls.push(args);
      const next = queue.shift();
      if (next instanceof Error) throw next;
      if (typeof next === 'function') return next(args);
      return next ?? '';
    },
  };
}

test('loadPolicyLabels reads the labels object from policy.json', () => {
  const file = tempPolicyFile({
    bug: { color: 'd73a4a', description: 'Broken' },
  });
  assert.deepEqual(loadPolicyLabels(file), {
    bug: { color: 'd73a4a', description: 'Broken' },
  });
});

test('loadPolicyLabels throws when the labels object is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'label-taxonomy-'));
  const file = path.join(dir, 'policy.json');
  fs.writeFileSync(file, JSON.stringify({ other: {} }));
  assert.throws(() => loadPolicyLabels(file), /No "labels" object found/);
});

test('listRepoLabels parses the gh label list payload', () => {
  const gh = fakeGh([
    JSON.stringify([{ name: 'bug', color: 'd73a4a', description: '' }]),
  ]);
  const labels = listRepoLabels(gh.run);
  assert.equal(labels.length, 1);
  assert.equal(labels[0].name, 'bug');
  assert.deepEqual(gh.calls[0].slice(0, 2), ['label', 'list']);
});

test('collectLabelUsage paginates until an empty page', () => {
  // Only full pages trigger another fetch, so pad to the page size.
  const page = (prefix) =>
    JSON.stringify(
      Array.from({ length: 100 }, (_, i) => ({
        labels: [{ name: `${prefix}${i}` }],
      })),
    );
  const gh = fakeGh([page('a'), page('b'), '[]']);
  const { usage, scanned, truncated } = collectLabelUsage('o/r', {
    run: gh.run,
  });
  assert.equal(scanned, 200);
  assert.equal(truncated, false);
  assert.equal(usage.get('a0'), 1);
  assert.equal(gh.calls.length, 3);
});

test('collectLabelUsage stops after a partial final page', () => {
  const partial = JSON.stringify([{ labels: [{ name: 'x' }] }]);
  const gh = fakeGh([partial]);
  const { scanned } = collectLabelUsage('o/r', { run: gh.run });
  assert.equal(scanned, 1);
  assert.equal(gh.calls.length, 1);
});

test('collectLabelUsage requests state=all so closed items are scanned', () => {
  const gh = fakeGh(['[]']);
  collectLabelUsage('o/r', { run: gh.run });
  assert.match(gh.calls[0].join(' '), /repos\/o\/r\/issues\?state=all/);
});

test('collectLabelUsage aggregates usage across issues and PRs', () => {
  const items = JSON.stringify([
    { labels: [{ name: 'bug' }, { name: 'CI' }] },
    { labels: [{ name: 'bug' }] },
    { labels: [] },
  ]);
  const gh = fakeGh([items]);
  const { usage } = collectLabelUsage('o/r', { run: gh.run });
  assert.equal(usage.get('bug'), 2);
  assert.equal(usage.get('ci'), 1);
});

test('collectLabelUsage truncates at max-items and marks the result truncated', () => {
  const page = JSON.stringify(
    Array.from({ length: 100 }, (_, i) => ({ labels: [{ name: `l${i}` }] })),
  );
  const gh = fakeGh([page, page]);
  const { scanned, truncated, incomplete } = collectLabelUsage('o/r', {
    run: gh.run,
    maxItems: 150,
  });
  assert.equal(scanned, 150);
  assert.equal(truncated, true);
  assert.equal(incomplete, false);
});

test('collectLabelUsage marks a failed page fetch incomplete, not truncated', () => {
  const page = JSON.stringify(
    Array.from({ length: 100 }, (_, i) => ({ labels: [{ name: `p${i}` }] })),
  );
  const gh = fakeGh([page, new Error('gh api boom')]);
  const original = console.error;
  const errors = [];
  console.error = (msg) => errors.push(String(msg));
  let result;
  try {
    result = collectLabelUsage('o/r', { run: gh.run });
  } finally {
    console.error = original;
  }
  assert.equal(result.scanned, 100);
  assert.equal(result.truncated, false);
  assert.equal(result.incomplete, true);
  assert.match(errors[0], /usage page 2 fetch failed: gh api boom/);
});

test('collectLabelUsage marks the scan incomplete at the page-loop bound', () => {
  const page = JSON.stringify(
    Array.from({ length: 100 }, (_, i) => ({ labels: [{ name: `l${i}` }] })),
  );
  const gh = fakeGh([page, page]);
  const { scanned, truncated, incomplete } = collectLabelUsage('o/r', {
    run: gh.run,
    maxPages: 2,
  });
  assert.equal(scanned, 200);
  assert.equal(truncated, false);
  assert.equal(incomplete, true);
});

test('resolveMaxItems accepts positive integers and falls back to the default otherwise', () => {
  assert.equal(resolveMaxItems(null), 5000);
  assert.equal(resolveMaxItems('150'), 150);
  assert.equal(resolveMaxItems('abc'), 5000);
  assert.equal(resolveMaxItems('0'), 5000);
  assert.equal(resolveMaxItems('-5'), 5000);
  // Partially numeric values must not lax-parse to a silent cap change.
  assert.equal(resolveMaxItems('150abc'), 5000);
  assert.equal(resolveMaxItems('5.9'), 5000);
  assert.equal(resolveMaxItems('1e9'), 5000);
  assert.equal(resolveMaxItems(''), 5000);
  // Non-canonical but valid spellings are accepted and applied as their
  // numeric value — no warning, no fallback.
  assert.equal(resolveMaxItems('0500'), 500);
  assert.equal(resolveMaxItems('05000'), 5000);
});

test('auditTaxonomy returns empty buckets on a clean taxonomy', () => {
  const result = auditTaxonomy({
    policyLabels: { bug: { color: 'd73a4a', description: 'Broken' } },
    repoLabels: [{ name: 'bug', color: 'd73a4a', description: 'Broken' }],
    usage: new Map([['bug', 3]]),
  });
  assert.equal(result.policyCount, 1);
  assert.equal(result.repoCount, 1);
  assert.deepEqual(result.missingFromPolicy, []);
  assert.deepEqual(result.missingFromRepo, []);
  assert.deepEqual(result.unused, []);
  assert.deepEqual(result.drifted, []);
});

test('auditTaxonomy reports orphan repo labels with usage counts', () => {
  const result = auditTaxonomy({
    policyLabels: {},
    repoLabels: [
      { name: 'stale', color: 'cccccc', description: '' },
      { name: 'bug', color: 'd73a4a', description: '' },
    ],
    usage: new Map([
      ['bug', 7],
      ['stale', 0],
    ]),
  });
  assert.deepEqual(result.missingFromPolicy, [
    { name: 'bug', usage: 7 },
    { name: 'stale', usage: 0 },
  ]);
});

test('auditTaxonomy reports policy labels missing from the repo', () => {
  const result = auditTaxonomy({
    policyLabels: {
      bug: { color: 'd73a4a', description: '' },
      gone: { color: '000000', description: '' },
    },
    repoLabels: [{ name: 'bug', color: 'd73a4a', description: '' }],
    usage: new Map([['bug', 1]]),
  });
  assert.deepEqual(result.missingFromRepo, ['gone']);
});

test('auditTaxonomy reports policy labels applied to zero items', () => {
  const result = auditTaxonomy({
    policyLabels: {
      used: { color: 'a', description: '' },
      idle: { color: 'b', description: '' },
    },
    repoLabels: [
      { name: 'used', color: 'a', description: '' },
      { name: 'idle', color: 'b', description: '' },
    ],
    usage: new Map([['used', 2]]),
  });
  assert.deepEqual(result.unused, ['idle']);
});

test('auditTaxonomy excludes orphans from the unused bucket', () => {
  const result = auditTaxonomy({
    policyLabels: {},
    repoLabels: [{ name: 'orphan', color: 'a', description: '' }],
    usage: new Map(),
  });
  assert.deepEqual(result.unused, []);
  assert.equal(result.missingFromPolicy.length, 1);
});

test('auditTaxonomy matches color case- and hash-insensitively', () => {
  const result = auditTaxonomy({
    policyLabels: { bug: { color: 'D73A4A', description: '' } },
    repoLabels: [{ name: 'bug', color: '#d73a4a', description: null }],
    usage: new Map([['bug', 1]]),
  });
  assert.deepEqual(result.drifted, []);
});

test('auditTaxonomy reports color and description drift', () => {
  const result = auditTaxonomy({
    policyLabels: { bug: { color: 'd73a4a', description: 'Something broke' } },
    repoLabels: [{ name: 'bug', color: 'ffffff', description: '' }],
    usage: new Map([['bug', 1]]),
  });
  assert.equal(result.drifted.length, 1);
  assert.equal(result.drifted[0].colorDrift, true);
  assert.equal(result.drifted[0].descriptionDrift, true);
});

test('auditTaxonomy matches label names case-insensitively', () => {
  const result = auditTaxonomy({
    policyLabels: { 'area/Planning': { color: 'a', description: '' } },
    repoLabels: [{ name: 'Area/planning', color: 'a', description: '' }],
    usage: new Map([['area/planning', 2]]),
  });
  assert.deepEqual(result.missingFromPolicy, []);
  assert.deepEqual(result.missingFromRepo, []);
  assert.deepEqual(result.unused, []);
});

test('renderReport caps long buckets and notes the overflow', () => {
  const result = {
    policyCount: 1,
    repoCount: 1,
    missingFromPolicy: [],
    missingFromRepo: Array.from({ length: 12 }, (_, i) => `label-${i}`),
    unused: [],
    drifted: [],
  };
  const report = renderReport(result, {
    scanned: 5,
    truncated: false,
    bucketCap: 10,
  });
  assert.match(report, /Missing from repo: 12/);
  assert.match(report, /and 2 more/);
  assert.doesNotMatch(report, /--json/);
  assert.doesNotMatch(report, /label-11\n- /);
  assert.match(report, /Usage scanned across \*\*5\*\* issue/);
});

test('renderReport suppresses the unused bucket when the scan is incomplete', () => {
  const result = {
    policyCount: 1,
    repoCount: 1,
    missingFromPolicy: [],
    missingFromRepo: [],
    unused: ['idle'],
    drifted: [],
  };
  const report = renderReport(result, { scanned: 10, incomplete: true });
  assert.match(report, /scan incomplete: usage counts may be understated/);
  assert.match(
    report,
    /Scan incomplete — usage counts are understated, so zero-usage labels are not reported\./,
  );
  // The title must not present the unreliable count as a real finding.
  assert.match(
    report,
    /Unused policy labels \(0 issues\/PRs\): not assessed \(scan incomplete\)/,
  );
  assert.doesNotMatch(report, /- `idle`/);
});

test('renderReport suppresses the unused bucket when the scan is truncated', () => {
  const result = {
    policyCount: 1,
    repoCount: 1,
    missingFromPolicy: [],
    missingFromRepo: [],
    unused: ['idle'],
    drifted: [],
  };
  const report = renderReport(result, { scanned: 42, truncated: true });
  assert.match(report, /truncated at `--max-items`/);
  // The title must not present the unreliable count as a real finding:
  // labels used only past the cap would look unused.
  assert.match(
    report,
    /Unused policy labels \(0 issues\/PRs\): not assessed \(scan truncated\)/,
  );
  assert.match(report, /labels used only on items past the cap/);
  assert.doesNotMatch(report, /- `idle`/);
});

test('renderReport marks truncated scans and renders clean buckets', () => {
  const result = {
    policyCount: 0,
    repoCount: 0,
    missingFromPolicy: [],
    missingFromRepo: [],
    unused: [],
    drifted: [],
  };
  const report = renderReport(result, { scanned: 42, truncated: true });
  assert.match(report, /truncated at `--max-items`/);
  assert.match(report, /None\. Taxonomy matches policy for this bucket\./);
});

test('emitAnnotations warns once per non-empty bucket and never for clean state', () => {
  const clean = {
    missingFromPolicy: [],
    missingFromRepo: [],
    unused: [],
    drifted: [],
  };
  const original = console.error;
  const lines = [];
  console.error = (line) => lines.push(String(line));
  try {
    emitAnnotations(clean);
    assert.equal(lines.length, 0);
    emitAnnotations({
      ...clean,
      unused: ['idle', 'idle2'],
      missingFromRepo: ['gone'],
    });
  } finally {
    console.error = original;
  }
  assert.equal(lines.length, 2);
  assert.match(
    lines[0],
    /::warning title=Label taxonomy::missingFromRepo has 1 entry: gone/,
  );
  assert.match(
    lines[1],
    /::warning title=Label taxonomy::unused has 2 entries/,
  );
});

test('emitAnnotations escapes names, warns about the scan, and skips unused while incomplete', () => {
  const original = console.error;
  const lines = [];
  console.error = (line) => lines.push(String(line));
  try {
    emitAnnotations(
      {
        missingFromPolicy: [],
        missingFromRepo: ['a%0Ab'],
        unused: ['idle'],
        drifted: [],
      },
      { incomplete: true },
    );
  } finally {
    console.error = original;
  }
  // One bucket warning plus the scan-incomplete warning; the suppressed
  // unused bucket emits nothing, and the %0A in the name cannot forge a
  // newline because % is escaped first.
  assert.equal(lines.length, 2);
  assert.match(lines[0], /missingFromRepo has 1 entry: a%250Ab/);
  assert.doesNotMatch(lines[0], /a%0Ab/);
  assert.match(lines[1], /scan incomplete: usage counts may be understated/);
});

test('emitAnnotations suppresses the unused bucket while truncated', () => {
  const original = console.error;
  const lines = [];
  console.error = (line) => lines.push(String(line));
  try {
    emitAnnotations(
      {
        missingFromPolicy: [],
        missingFromRepo: [],
        unused: ['idle'],
        drifted: [],
      },
      { truncated: true },
    );
  } finally {
    console.error = original;
  }
  // The suppressed unused bucket emits nothing; the truncated-scan warning
  // is the only annotation.
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /scan truncated at `--max-items`: labels used only past the cap would look unused; unused bucket suppressed/,
  );
});

test('emitAnnotations escapes bare carriage returns in label names', () => {
  const original = console.error;
  const lines = [];
  console.error = (line) => lines.push(String(line));
  try {
    emitAnnotations({
      missingFromPolicy: [],
      missingFromRepo: ['a\rb'],
      unused: [],
      drifted: [],
    });
  } finally {
    console.error = original;
  }
  // A lone CR must not survive into the workflow-command line.
  assert.equal(lines.length, 1);
  assert.match(lines[0], /missingFromRepo has 1 entry: a%0Db/);
  assert.doesNotMatch(lines[0], /\r/);
});

function runScript(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'label-taxonomy-'));
  const file = path.join(dir, 'policy.json');
  fs.writeFileSync(file, JSON.stringify({ nope: true }));
  return spawnSync(
    process.execPath,
    ['--', SCRIPT, '--repo', 'o/r', '--policy-file', file, ...args],
    { encoding: 'utf8' },
  );
}

test('invalid --max-items values warn instead of silently changing the cap', () => {
  const lax = runScript(['--max-items', '1e9']);
  assert.equal(lax.status, 0);
  assert.match(lax.stderr, /ignoring invalid --max-items "1e9"; using 5000/);

  const trailing = runScript(['--max-items']);
  assert.equal(trailing.status, 0);
  assert.match(
    trailing.stderr,
    /--max-items requires a positive integer value; using 5000/,
  );

  const canonical = runScript(['--max-items', '150']);
  assert.equal(canonical.status, 0);
  assert.doesNotMatch(canonical.stderr, /--max-items/);

  // Accepted non-canonical spellings apply without claiming a fallback.
  const applied = runScript(['--max-items', '0500']);
  assert.equal(applied.status, 0);
  assert.doesNotMatch(applied.stderr, /--max-items/);
});

test('--json mode emits an error document on stdout when the audit fails', () => {
  const run = runScript(['--json']);
  assert.equal(run.status, 0);
  // stdout carries the machine-readable failure, not an empty stream.
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.incomplete, true);
  assert.match(doc.error, /No "labels" object found/);
});

test('maintenance.yml wires the audit off the critical path with a step summary', () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, '..', '..', 'maintenance.yml'),
    'utf8',
  );
  const step =
    workflow.split('- id: label_taxonomy')[1]?.split('- id: ')[0] ?? '';
  assert.ok(step.length > 0, 'label_taxonomy step exists in maintenance.yml');
  assert.match(step, /continue-on-error: true/);
  assert.match(step, /label-taxonomy-audit\.cjs/);
  assert.match(step, /--policy-file \.github\/workflows\/policy\.json/);
  assert.match(step, /--summary-file/);
  assert.match(step, /GITHUB_STEP_SUMMARY/);
  assert.match(step, /GH_TOKEN: \$\{\{ secrets\.GH_PAT \}\}/);
  assert.doesNotMatch(step, /github\.event\./);
});
