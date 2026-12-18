/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isHeadMovedMergeError,
  isTerminalMergePolicyRefusal,
} = require('../project-manager.cjs');

const EXACT_LINE =
  'Pull request owner/repo#123 is not mergeable: the base branch policy prohibits the merge.';

test('accepts the exact refusal line', () => {
  assert.equal(
    isTerminalMergePolicyRefusal({ status: 1, stderr: EXACT_LINE }, 123),
    true,
  );
});

test('accepts the line with the X prefix', () => {
  const stderr = `X ${EXACT_LINE}`;
  assert.equal(isTerminalMergePolicyRefusal({ status: 1, stderr }, 123), true);
});

test('accepts CRLF-separated multi-line stderr', () => {
  const stderr = `gh: something failed\r\n${EXACT_LINE}\r\nanother line`;
  assert.equal(isTerminalMergePolicyRefusal({ status: 1, stderr }, 123), true);
});

test('accepts leading and trailing whitespace around the line', () => {
  const stderr = `   \t${EXACT_LINE}   `;
  assert.equal(isTerminalMergePolicyRefusal({ status: 1, stderr }, 123), true);
});

test('accepts the exact line when it is not the first stderr line', () => {
  const stderr = `first line\nsecond line\n${EXACT_LINE}\nlast line`;
  assert.equal(isTerminalMergePolicyRefusal({ status: 1, stderr }, 123), true);
});

test('rejects exit statuses other than 1', () => {
  for (const status of [0, 2, undefined]) {
    assert.equal(
      isTerminalMergePolicyRefusal({ status, stderr: EXACT_LINE }, 123),
      false,
    );
  }
});

test('rejects a refusal line for a different PR number', () => {
  assert.equal(
    isTerminalMergePolicyRefusal({ status: 1, stderr: EXACT_LINE }, 124),
    false,
  );
});

test('rejects extra prefix text on the same line', () => {
  const stderr = `error: ${EXACT_LINE}`;
  assert.equal(isTerminalMergePolicyRefusal({ status: 1, stderr }, 123), false);
});

test('rejects an ANSI-wrapped refusal line', () => {
  const stderr = `\u001b[31m${EXACT_LINE}\u001b[0m`;
  assert.equal(isTerminalMergePolicyRefusal({ status: 1, stderr }, 123), false);
});

test('rejects HTTP 503 text', () => {
  const stderr = 'HTTP 503: Service Unavailable';
  assert.equal(isTerminalMergePolicyRefusal({ status: 1, stderr }, 123), false);
});

test('rejects empty or undefined stderr and a null error', () => {
  assert.equal(
    isTerminalMergePolicyRefusal({ status: 1, stderr: '' }, 123),
    false,
  );
  assert.equal(
    isTerminalMergePolicyRefusal({ status: 1, stderr: undefined }, 123),
    false,
  );
  assert.equal(isTerminalMergePolicyRefusal(null, 123), false);
});

const HEAD_MOVED = 'Head branch was modified. Review and try the merge again.';

test('head-moved matcher accepts the plain, X-prefixed and GraphQL forms', () => {
  for (const stderr of [
    HEAD_MOVED,
    `X ${HEAD_MOVED}`,
    `GraphQL: ${HEAD_MOVED}`,
    `X GraphQL: ${HEAD_MOVED}`,
    `gh: failed\r\n${HEAD_MOVED}\r\n`,
    `  ${HEAD_MOVED}  `,
  ]) {
    assert.equal(isHeadMovedMergeError({ status: 1, stderr }), true, stderr);
  }
});

test('head-moved matcher rejects other statuses, embedded text and empty input', () => {
  assert.equal(isHeadMovedMergeError({ status: 2, stderr: HEAD_MOVED }), false);
  assert.equal(
    isHeadMovedMergeError({ status: 1, stderr: `error: ${HEAD_MOVED}` }),
    false,
  );
  assert.equal(isHeadMovedMergeError({ status: 1, stderr: '' }), false);
  assert.equal(isHeadMovedMergeError({ status: 1 }), false);
  assert.equal(isHeadMovedMergeError(null), false);
});
