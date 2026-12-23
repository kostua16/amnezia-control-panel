/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateExternalReview,
  summaryVerdict,
} = require('../evaluate-external-review.cjs');

const head = 'abc123';
const pr = { headRefOid: head };
const kilo = { login: 'kilo-code-bot[bot]', type: 'Bot' };
const now = '2026-06-24T12:00:00Z';

function summary(body, createdAt = now) {
  return {
    user: kilo,
    body: `<!-- kilo-review -->\n${body}`,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

function review(commitId = head, submittedAt = now) {
  return {
    user: kilo,
    commit_id: commitId,
    submitted_at: submittedAt,
  };
}

test('summaryVerdict detects Kilo pass and block states', () => {
  assert.equal(summaryVerdict('Status: No Issues Found'), 'passed');
  assert.equal(summaryVerdict('Status: 2 Issues Found'), 'blocked');
  assert.equal(
    summaryVerdict('Status: No Issues Found\nStatus: 1 Issue Found'),
    'blocked',
  );
  assert.equal(
    summaryVerdict('Recommendation: Address before merge'),
    'blocked',
  );
  assert.equal(summaryVerdict('Still running'), null);
});

test('summaryVerdict ignores archived Kilo review history', () => {
  assert.equal(
    summaryVerdict(`Status: No Issues Found
<!-- kilo-review-history -->
Status: 1 Issue Found
Recommendation: Address before merge`),
    'passed',
  );
});

test('current-head Kilo No Issues Found passes', () => {
  const result = evaluateExternalReview({
    pr,
    reviews: [review()],
    comments: [summary('Status: No Issues Found')],
    now,
  });

  assert.equal(result.state, 'passed');
});

test('current-head Kilo issues block', () => {
  const result = evaluateExternalReview({
    pr,
    reviews: [review()],
    comments: [summary('Status: 1 Issue Found')],
    now,
  });

  assert.equal(result.state, 'blocked');
});

test('edited Kilo pass summary after the current head passes even when pending status is newer', () => {
  const result = evaluateExternalReview({
    pr: { ...pr, headCommittedAt: '2026-06-24T11:45:00Z' },
    comments: [summary('Status: No Issues Found', '2026-06-24T11:50:00Z')],
    statuses: [
      {
        context: 'pr-flow/kilo-review',
        state: 'pending',
        created_at: '2026-06-24T11:55:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'passed');
});

test('edited Kilo issue summary after the current head blocks even when pending status is newer', () => {
  const result = evaluateExternalReview({
    pr: { ...pr, headCommittedAt: '2026-06-24T11:45:00Z' },
    comments: [summary('Status: 1 Issue Found', '2026-06-24T11:50:00Z')],
    statuses: [
      {
        context: 'pr-flow/kilo-review',
        state: 'pending',
        created_at: '2026-06-24T11:55:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'blocked');
});

test('edited Kilo summary before the current head remains ignored', () => {
  const result = evaluateExternalReview({
    pr: { ...pr, headCommittedAt: '2026-06-24T11:50:00Z' },
    comments: [summary('Status: 1 Issue Found', '2026-06-24T11:45:00Z')],
    statuses: [
      {
        context: 'pr-flow/kilo-review',
        state: 'pending',
        created_at: '2026-06-24T11:55:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'pending');
});

test('edited Kilo pass summary ignores old issue history', () => {
  const result = evaluateExternalReview({
    pr: { ...pr, headCommittedAt: '2026-06-24T11:45:00Z' },
    comments: [
      summary(
        `Status: No Issues Found
<!-- kilo-review-history -->
Status: 1 Issue Found
Recommendation: Address before merge`,
        '2026-06-24T11:50:00Z',
      ),
    ],
    statuses: [
      {
        context: 'pr-flow/kilo-review',
        state: 'pending',
        created_at: '2026-06-24T11:55:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'passed');
});

test('current-head inline Kilo comments block even without a summary', () => {
  const result = evaluateExternalReview({
    pr,
    reviewComments: [
      {
        user: kilo,
        commit_id: head,
        body: 'guard the null path',
      },
    ],
    now,
  });

  assert.equal(result.state, 'blocked');
});

test('current-head Kilo pass summary clears older inline comments', () => {
  const result = evaluateExternalReview({
    pr,
    reviews: [review(head, '2026-06-24T11:50:00Z')],
    reviewComments: [
      {
        user: kilo,
        commit_id: head,
        body: 'old issue',
        created_at: '2026-06-24T11:55:00Z',
      },
    ],
    comments: [summary('Status: No Issues Found', '2026-06-24T12:00:00Z')],
    now,
  });

  assert.equal(result.state, 'passed');
});

test('newer current-head inline Kilo comments still block after a pass summary', () => {
  const result = evaluateExternalReview({
    pr,
    reviews: [review(head, '2026-06-24T11:40:00Z')],
    comments: [summary('Status: No Issues Found', '2026-06-24T11:50:00Z')],
    reviewComments: [
      {
        user: kilo,
        commit_id: head,
        body: 'new issue',
        created_at: '2026-06-24T11:55:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'blocked');
});

test('old-head Kilo issues do not block current head', () => {
  const result = evaluateExternalReview({
    pr,
    reviews: [review('old-head')],
    reviewComments: [
      {
        user: kilo,
        commit_id: 'old-head',
        body: 'old issue',
      },
    ],
    comments: [summary('Status: 1 Issue Found', '2026-06-24T11:40:00Z')],
    statuses: [
      {
        context: 'pr-flow/kilo-review',
        state: 'pending',
        created_at: '2026-06-24T11:45:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'pending');
});

test('cancelled or skipped Kilo check skips the external gate', () => {
  for (const conclusion of ['cancelled', 'skipped']) {
    const result = evaluateExternalReview({
      pr,
      checkRuns: [{ name: 'Kilo Code Review', conclusion }],
      now,
    });
    assert.equal(result.state, 'skipped');
  }
});

test('current-head Kilo blockers win over cancelled or skipped check-runs', () => {
  const result = evaluateExternalReview({
    pr,
    reviews: [review()],
    comments: [summary('Status: 1 Issue Found')],
    checkRuns: [{ name: 'Kilo Code Review', conclusion: 'cancelled' }],
    now,
  });

  assert.equal(result.state, 'blocked');
});

test('marker-only Kilo summary is current when posted after the pending status', () => {
  const result = evaluateExternalReview({
    pr,
    comments: [summary('Status: 1 Issue Found', '2026-06-24T11:50:00Z')],
    statuses: [
      {
        context: 'pr-flow/kilo-review',
        state: 'pending',
        created_at: '2026-06-24T11:45:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'blocked');
});

test('marker-only Kilo summary before current pending status is ignored', () => {
  const result = evaluateExternalReview({
    pr,
    comments: [summary('Status: 1 Issue Found', '2026-06-24T11:40:00Z')],
    statuses: [
      {
        context: 'pr-flow/kilo-review',
        state: 'pending',
        created_at: '2026-06-24T11:45:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'pending');
});

test('no current-head Kilo reply is pending before 30 minutes', () => {
  const result = evaluateExternalReview({
    pr,
    statuses: [
      {
        context: 'pr-flow/kilo-review',
        state: 'pending',
        created_at: '2026-06-24T11:45:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'pending');
});

test('no current-head Kilo reply skips after 30 minutes', () => {
  const result = evaluateExternalReview({
    pr,
    statuses: [
      {
        context: 'pr-flow/kilo-review',
        state: 'pending',
        created_at: '2026-06-24T11:29:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'skipped');
});

// The orchestrator arms `pr-flow/kilo-review` pending on every wake; each
// re-post appends a new status, so the oldest status is the stable marker of
// when the head entered the flow.
function armedStatus(createdAt) {
  return {
    context: 'pr-flow/kilo-review',
    state: 'pending',
    created_at: createdAt,
  };
}

test('no Kilo activity on an old head skips even while the pending status keeps being re-armed', () => {
  const result = evaluateExternalReview({
    pr,
    statuses: [
      armedStatus('2026-06-24T11:10:00Z'),
      armedStatus('2026-06-24T11:55:00Z'),
    ],
    now,
  });

  assert.equal(result.state, 'skipped');
});

test('no Kilo activity skips after the wait anchored to the oldest check-run timestamp', () => {
  const result = evaluateExternalReview({
    pr,
    checkRuns: [
      {
        name: 'CI / test',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-06-24T11:00:00Z',
      },
    ],
    now,
  });

  assert.equal(result.state, 'skipped');
});

test('no Kilo activity stays pending before the wait elapses since the first status', () => {
  const result = evaluateExternalReview({
    pr,
    statuses: [armedStatus('2026-06-24T11:45:00Z')],
    now,
  });

  assert.equal(result.state, 'pending');
});

test('no Kilo activity with no observable flow timestamps fails closed to pending', () => {
  const result = evaluateExternalReview({
    pr,
    now,
  });

  assert.equal(result.state, 'pending');
});

test('a backdated head commit does not skip the gate before the wait elapses', () => {
  const result = evaluateExternalReview({
    pr: { ...pr, headCommittedAt: '2020-01-01T00:00:00Z' },
    statuses: [armedStatus('2026-06-24T11:45:00Z')],
    now,
  });

  assert.equal(result.state, 'pending');
});

test('a future-dated head commit still ages out from the flow anchor', () => {
  const result = evaluateExternalReview({
    pr: { ...pr, headCommittedAt: '2030-01-01T00:00:00Z' },
    statuses: [
      armedStatus('2026-06-24T11:10:00Z'),
      armedStatus('2026-06-24T11:55:00Z'),
    ],
    now,
  });

  assert.equal(result.state, 'skipped');
});

test('a queued Kilo check run keeps waiting within the widened grace window', () => {
  const result = evaluateExternalReview({
    pr,
    checkRuns: [
      { name: 'Kilo Code Review', status: 'queued', conclusion: null },
    ],
    statuses: [
      armedStatus('2026-06-24T11:40:00Z'),
      armedStatus('2026-06-24T11:55:00Z'),
    ],
    now,
  });

  assert.equal(result.state, 'pending');
});

test('a queued Kilo check run without a verdict skips at the absolute cap', () => {
  const result = evaluateExternalReview({
    pr,
    checkRuns: [
      { name: 'Kilo Code Review', status: 'queued', conclusion: null },
    ],
    statuses: [
      armedStatus('2026-06-24T11:00:00Z'),
      armedStatus('2026-06-24T11:55:00Z'),
    ],
    now,
  });

  assert.equal(result.state, 'skipped');
});

test('a suggestions-only inline comment on the current head widens the grace window', () => {
  const result = evaluateExternalReview({
    pr,
    reviewComments: [
      {
        user: kilo,
        commit_id: head,
        body: '**SUGGESTION:** consider renaming x',
        created_at: '2026-06-24T11:30:00Z',
      },
    ],
    statuses: [
      armedStatus('2026-06-24T11:10:00Z'),
      armedStatus('2026-06-24T11:55:00Z'),
    ],
    now,
  });

  assert.equal(result.state, 'pending');
});

test('a stale Kilo summary for an old head does not stop the current head from skipping', () => {
  const result = evaluateExternalReview({
    pr,
    comments: [summary('Status: 1 Issue Found', '2026-06-24T10:00:00Z')],
    statuses: [
      armedStatus('2026-06-24T11:10:00Z'),
      armedStatus('2026-06-24T11:55:00Z'),
    ],
    now,
  });

  assert.equal(result.state, 'skipped');
});

test('a current-head Kilo review without a summary widens the grace window', () => {
  const result = evaluateExternalReview({
    pr,
    reviews: [review(head, '2026-06-24T11:50:00Z')],
    statuses: [
      armedStatus('2026-06-24T11:10:00Z'),
      armedStatus('2026-06-24T11:55:00Z'),
    ],
    now,
  });

  assert.equal(result.state, 'pending');
});

test('a marker-only current summary without a verdict skips at the absolute cap', () => {
  const result = evaluateExternalReview({
    pr,
    comments: [summary('Status: Still running', '2026-06-24T11:50:00Z')],
    statuses: [
      armedStatus('2026-06-24T11:00:00Z'),
      armedStatus('2026-06-24T11:40:00Z'),
    ],
    now,
  });

  assert.equal(result.state, 'skipped');
});
