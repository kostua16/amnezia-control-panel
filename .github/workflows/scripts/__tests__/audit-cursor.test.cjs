const assert = require('node:assert/strict');
const test = require('node:test');
const { readState, nextState } = require('../audit-cursor.cjs');
const { FOCUS_AREAS, validateChangedFiles } = require('../audit-focus.cjs');

const ref = 'refs/heads/main';
const initial = readState([], ref);

function comment(state) {
  return {
    id: 12,
    user: { login: 'github-actions[bot]' },
    body: `${initial.marker}\n${JSON.stringify(state)}`,
  };
}

test('cursor bootstraps, advances and wraps by stable area name', () => {
  let state = initial;
  for (const [index, area] of FOCUS_AREAS.entries()) {
    assert.equal(state.next, area.name);
    const next = nextState(state, index + 1, index, area.name);
    state = readState([comment(next)], ref);
  }
  assert.equal(state.next, initial.next);
});

test('completed retries no-op and changed predecessors reject newer writers', () => {
  const state = readState(
    [comment(nextState(initial, 5, 0, initial.next))],
    ref,
  );
  assert.equal(nextState(state, 5, 0, initial.next), null);
  assert.equal(nextState(state, 4, 0, initial.next), null);
  assert.throws(() => nextState(state, 6, 0, initial.next), /changed/);
});

test('malformed and duplicate cursor records fail closed and refs stay separate', () => {
  const record = comment({ version: 1, completed: 2, next: 'hooks' });
  assert.throws(() => readState([comment({})], ref), /Invalid/);
  assert.throws(() => readState([record, record], ref), /Duplicate/);
  assert.equal(readState([record], 'refs/heads/feature').completed, 0);
});

test('runnable regression tests require a primary edit outside the tests area', () => {
  const focus = FOCUS_AREAS[0];
  const regression = 'src/lib/__tests__/component.test.ts';
  assert.equal(validateChangedFiles([regression], focus).valid, false);
  assert.equal(
    validateChangedFiles(['src/components/App.tsx', regression], focus).valid,
    true,
  );
  assert.throws(() => validateChangedFiles([], {}), /invalid audit focus/);
});
