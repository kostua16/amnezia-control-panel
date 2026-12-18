/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');

const { escapeInline, renderQuickPlan } = require('../upsert-planning-pr.cjs');

function hasControlBytes(value) {
  return [...value].some((ch) => {
    const code = ch.codePointAt(0);
    return (
      (code < 0x20 && !' \t\n\r'.includes(ch)) ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    );
  });
}

/**
 * Invariant: rendered planning artifacts must never carry raw terminal
 * control bytes (a lone ESC makes `gh pr diff` refuse to render the PR and
 * can trigger terminal escape handling when maintainers display the file).
 */
test('escapeInline removes ANSI sequences whole, leaving no parameter residue', () => {
  const output = escapeInline('Strip \x1b[31mcolored\x1b[0m stderr lines');

  assert.equal(output, 'Strip colored stderr lines');
  assert.equal(hasControlBytes(output), false);
});

test('escapeInline separates tokens instead of fusing them on control bytes', () => {
  assert.equal(escapeInline('foo' + String.fromCharCode(0) + 'bar'), 'foo bar');
});

test('escapeInline strips C1 and bidi controls as separators', () => {
  const output = escapeInline(
    'x' + String.fromCharCode(0x202e) + 'y' + String.fromCharCode(0x9b) + 'z',
  );

  assert.equal(output, 'x y z');
  assert.equal(hasControlBytes(output), false);
});

test('escapeInline preserves HTML comment content instead of dropping it', () => {
  const output = escapeInline(
    'dedupes on the first-line marker `<!-- pm-merge-policy-refusal pr=1356 head=abc123 -->`',
  );

  assert.equal(
    output,
    "dedupes on the first-line marker ' pm-merge-policy-refusal pr=1356 head=abc123 '",
  );
});

test('escapeInline keeps mid-sentence comments from fusing words', () => {
  assert.equal(
    escapeInline('before<!-- hidden -->after'),
    'before hidden after',
  );
});

test('escapeInline neutralizes nested and unclosed comment delimiters', () => {
  assert.equal(escapeInline('foo<!-- <!-- -->bar'), 'foo <!- - bar');
  assert.equal(escapeInline('trailing <!-- oops'), 'trailing <!- - oops');
});

test('renderQuickPlan keeps the marker contract and drops control bytes', () => {
  const plan = renderQuickPlan({
    sourcePrNumber: 1356,
    sourcePrTitle: 'fix(ci): pin project-manager merges',
    sourcePrUrl: 'https://example.com/pr/1356',
    summary: 'Pin merges and dedupe tracker comments.',
    quickTasks: [
      {
        title: 'Prune superseded-head tracker comments',
        rationale:
          'dedupes on the first-line marker `<!-- pm-merge-policy-refusal pr=1356 head=abc123 -->` after stripping \x1b[...m noise',
        owner: 'gsd-quick',
        artifact_type: 'quick-task',
      },
    ],
    phaseSuggestions: [],
  });

  const taskLine = plan.split('\n').find((line) => line.includes('Prune'));
  assert.ok(taskLine, 'quick task line is rendered');
  assert.match(taskLine, /pm-merge-policy-refusal pr=1356 head=abc123/);
  assert.equal(hasControlBytes(plan), false);
});
