/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const {
  PR_PRODUCER_REGISTRY,
  alignmentActionsForDecision,
  attachRepairRunsToPullRequest,
  buildPlan,
  classifyPrForAlignment,
  creationTimeAutomationNeedsReview,
  decidePrAction,
  findMergePolicyTracker,
  isTrustedStateComment,
  latestProjectManagerState,
  deriveCheckStatusFromPrChecks,
  deriveCheckStatusFromRollup,
  firstKnownCheckStatus,
  mergePolicyFingerprint,
  detectPrProducingWorkflows,
  duplicateAutomationPrActions,
  parseFixReviewSummaryComment,
  parseRebaseSummaryComment,
  parseReviewJson,
  parseStateComment,
  pickReviewAction,
  renderStateBody,
  registryCoverage,
  safeIssueForFix,
  scheduleHealth,
  selectPrInspectionCandidates,
  selectRoute,
} = require('../project-manager.cjs');

const NOW = '2026-07-01T10:00:00.000Z';
const OLD_HEAD = '2026-07-01T04:00:00.000Z';
const READY_2H = '2026-07-01T08:00:00.000Z';
const READY_9H = '2026-07-01T01:00:00.000Z';

function pr(overrides = {}) {
  return {
    number: 42,
    title: 'feature',
    url: 'https://example.test/pull/42',
    state: 'OPEN',
    isDraft: false,
    isCrossRepository: false,
    headRefName: 'feature',
    headRefOid: 'abc123',
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    labels: [],
    updatedAt: '2026-07-01T09:00:00.000Z',
    headCommittedAt: '2026-07-01T09:00:00.000Z',
    checkStatus: { status: 'pending' },
    ...overrides,
  };
}

function readyPr(overrides = {}) {
  return pr({
    labels: ['ai-review-passed', 'security-review-passed'],
    checkStatus: { status: 'passed' },
    ...overrides,
  });
}

function issue(overrides = {}) {
  return {
    number: 10,
    title: 'bug',
    state: 'OPEN',
    labels: [],
    updatedAt: '2026-07-01T09:00:00.000Z',
    body: '',
    comments: [],
    ...overrides,
  };
}

function actionTypes(plan) {
  return plan.actions.map((action) => action.type);
}

function comment(body, overrides = {}) {
  return {
    body,
    createdAt: '2026-07-01T09:30:00.000Z',
    updatedAt: '2026-07-01T09:30:00.000Z',
    author_association: 'OWNER',
    author: { type: 'User' },
    ...overrides,
  };
}

function rebaseSummary({ heading, head = 'abc123', run = 123, extra = [] }) {
  return comment(
    [
      '<!-- rebase-pr-summary -->',
      `## ${heading}`,
      '',
      `- Head SHA: \`${head}\``,
      `- Run: https://example.test/actions/runs/${run}`,
      '',
      ...extra,
      '<!-- updated: 2026-07-01T09:30:00.000Z -->',
    ].join('\n'),
  );
}

function fixReviewSummary({ heading, head = 'abc123', run = 123, extra = [] }) {
  return comment(
    [
      '<!-- fix-review-summary -->',
      `## FIX-REVIEW Report: ${heading}`,
      '',
      '- Command: `/fix-review`',
      `- Head SHA: \`${head}\``,
      `- Run: https://example.test/actions/runs/${run}`,
      '',
      ...extra,
      '<!-- updated: 2026-07-01T09:30:00.000Z -->',
    ].join('\n'),
  );
}

test('PM1: PR pressure selects latest 10 PRs', () => {
  const prs = Array.from({ length: 12 }, (_, index) =>
    pr({
      number: index + 1,
      updatedAt: `2026-07-01T09:${String(index).padStart(2, '0')}:00.000Z`,
    }),
  );
  const plan = buildPlan(
    { now: NOW, openPrCount: 12, openIssueCount: 0, openPullRequests: prs },
    { prLimit: 10, now: NOW },
  );

  assert.equal(plan.route, 'prs');
  assert.equal(plan.decisions.length, 10);
  assert.deepEqual(
    plan.decisions.map((decision) => decision.pr),
    [12, 11, 10, 9, 8, 7, 6, 5, 4, 3],
  );
});

test('PM1b: PR pressure keeps older stateful PRs in the inspection set', () => {
  const prs = Array.from({ length: 12 }, (_, index) =>
    pr({
      number: index + 1,
      updatedAt: `2026-07-01T09:${String(index).padStart(2, '0')}:00.000Z`,
      labels: index === 0 ? ['flow/manual-only'] : [],
    }),
  );
  const candidates = selectPrInspectionCandidates(prs, 10);

  assert.deepEqual(
    candidates.map((candidate) => candidate.number),
    [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 1],
  );
});

test('PM1b-edge: no stateful PRs yields pure truncation', () => {
  const prs = Array.from({ length: 5 }, (_, i) =>
    pr({
      number: i + 1,
      updatedAt: `2026-07-01T09:${String(i).padStart(2, '0')}:00.000Z`,
    }),
  );
  const candidates = selectPrInspectionCandidates(prs, 3);
  assert.deepEqual(
    candidates.map((c) => c.number),
    [5, 4, 3],
  );
});

test('PM1b-edge: limit=0 returns only attention PRs', () => {
  const prs = [
    pr({ number: 1, updatedAt: '2026-07-01T09:00:00.000Z' }),
    pr({
      number: 2,
      updatedAt: '2026-07-01T09:01:00.000Z',
      labels: ['flow/manual-only'],
    }),
  ];
  const candidates = selectPrInspectionCandidates(prs, 0);
  assert.deepEqual(
    candidates.map((c) => c.number),
    [2],
  );
});

test('PM1b-edge: limit exceeds array length returns all PRs plus attention fallback', () => {
  const prs = Array.from({ length: 3 }, (_, i) =>
    pr({
      number: i + 1,
      updatedAt: `2026-07-01T09:${String(i).padStart(2, '0')}:00.000Z`,
    }),
  );
  const candidates = selectPrInspectionCandidates(prs, 100);
  assert.deepEqual(
    candidates.map((c) => c.number),
    [3, 2, 1],
  );
});

test('PM1b-edge: multiple attention labels on same PR produce no duplicate', () => {
  const prs = [
    pr({
      number: 1,
      updatedAt: '2026-07-01T09:00:00.000Z',
      labels: ['flow/manual-only', 'ai-review-concerns'],
    }),
    pr({ number: 2, updatedAt: '2026-07-01T09:01:00.000Z' }),
  ];
  const candidates = selectPrInspectionCandidates(prs, 1);
  assert.deepEqual(
    candidates.map((c) => c.number),
    [2, 1],
  );
  assert.equal(candidates.length, 2);
});

test('PM1b-edge: PR outside limit without attention label stays excluded', () => {
  const prs = Array.from({ length: 4 }, (_, i) =>
    pr({
      number: i + 1,
      updatedAt: `2026-07-01T09:${String(i).padStart(2, '0')}:00.000Z`,
    }),
  );
  const candidates = selectPrInspectionCandidates(prs, 2);
  assert.deepEqual(
    candidates.map((c) => c.number),
    [4, 3],
  );
});

test('PM2: issue pressure selects latest 10 standalone issues', () => {
  const issues = Array.from({ length: 12 }, (_, index) =>
    issue({
      number: index + 1,
      updatedAt: `2026-07-01T09:${String(index).padStart(2, '0')}:00.000Z`,
    }),
  );
  const plan = buildPlan(
    { now: NOW, openPrCount: 5, openIssueCount: 12, openIssues: issues },
    { issueLimit: 10, now: NOW },
  );

  assert.equal(plan.route, 'issues');
  assert.equal(plan.actions.length, 10);
  assert.deepEqual(
    plan.actions.map((action) => action.number),
    [12, 11, 10, 9, 8, 7, 6, 5, 4, 3],
  );
});

test('PM3: low pressure enters low-load route', () => {
  assert.equal(
    selectRoute({ openPrCount: 5, openIssueCount: 5 }, { route: 'auto' }),
    'low-load',
  );
});

test('PM4: stale current-head Code Review older than 5h posts /rebase', () => {
  const action = decidePrAction(
    pr({
      codeReview: { stale: true },
      headCommittedAt: OLD_HEAD,
      checkStatus: { status: 'passed' },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'rebase');
  assert.equal(action.actions[0].body, '/rebase');
});

test('PM5: current-head no-op rebase suppresses repeat /rebase', () => {
  const action = decidePrAction(
    pr({
      codeReview: { stale: true },
      headCommittedAt: OLD_HEAD,
      checkStatus: { status: 'passed' },
      rebase: {
        latest: {
          body: 'Pushed: no (no changes after rebase)',
          conclusion: 'success',
        },
      },
    }),
    { now: NOW },
  );

  assert.notEqual(action?.actionKey, 'rebase');
});

test('PM6: conflicting PR posts /rebase', () => {
  const action = decidePrAction(pr({ mergeable: 'CONFLICTING' }), {
    now: NOW,
  });

  assert.equal(action.actionKey, 'rebase');
  assert.equal(action.actions[0].body, '/rebase');
});

test('PM7: failed checks post /fix', () => {
  const action = decidePrAction(pr({ checkStatus: { status: 'failed' } }), {
    now: NOW,
  });

  assert.equal(action.actionKey, 'fix');
  assert.equal(action.actions[0].body, '/fix');
});

test('PM8: review blockers post /fix-review', () => {
  const action = decidePrAction(
    pr({
      labels: ['ai-review-concerns'],
      checkStatus: { status: 'passed' },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'fix-review');
  assert.equal(action.actions[0].body, '/fix-review');
});

test('PM9: ready PR dispatches finalizer first', () => {
  const action = decidePrAction(readyPr(), { now: NOW });

  assert.equal(action.actionKey, 'finalizer');
  assert.equal(action.actions[0].workflow, 'pr-finalizer.yml');
});

test('PM10: ready PR open after 1h opens workflow issue and /fix', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/finalizer-dispatched',
      ],
      projectManagerState: { headSha: 'abc123', readySince: READY_2H },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'direct-merge');
  assert.deepEqual(actionTypes(action), [
    'create-or-reuse-issue',
    'comment',
    'direct-merge-review-required',
    'upsert-pr-state',
  ]);
});

test('PM11: ready PR open after 1h direct-merges after review returns merge', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/finalizer-dispatched',
      ],
      projectManagerState: { headSha: 'abc123', readySince: READY_2H },
      projectManagerReview: { decision: 'merge', reason: 'safe' },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'direct-merge');
  assert(actionTypes(action).includes('merge-pr'));
});

test('PM12: project-manager review hold blocks direct merge', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/finalizer-dispatched',
      ],
      projectManagerState: { headSha: 'abc123', readySince: READY_2H },
      projectManagerReview: { decision: 'hold', reason: 'risk' },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'direct-merge');
  assert(!actionTypes(action).includes('merge-pr'));
});

test('PM13: manual-only PR with maintainer approval can direct-merge after review', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
        'maintainer-approved',
      ],
      projectManagerState: { headSha: 'abc123', readySince: READY_2H },
      projectManagerReview: { decision: 'merge', reason: 'approved' },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'manual-direct-merge');
  assert(actionTypes(action).includes('merge-pr'));
});

test('PM14: manual-only PR with no rejection for 8h can direct-merge after review', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
      ],
      projectManagerState: { headSha: 'abc123', readySince: READY_9H },
      projectManagerReview: { decision: 'merge', reason: 'aged out' },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'manual-direct-merge');
  assert(actionTypes(action).includes('merge-pr'));
});

test('PM15: manual-only PR with project-manager hold does not merge', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
      ],
      comments: [
        {
          body: 'project-manager: hold',
          author_association: 'OWNER',
        },
      ],
      projectManagerState: { headSha: 'abc123', readySince: READY_9H },
      projectManagerReview: { decision: 'merge' },
    }),
    { now: NOW },
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM16: manual-only PR with CHANGES_REQUESTED does not merge', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
      ],
      reviews: [
        {
          state: 'CHANGES_REQUESTED',
          author_association: 'OWNER',
          commit_id: 'abc123',
        },
      ],
      projectManagerState: { headSha: 'abc123', readySince: READY_9H },
      projectManagerReview: { decision: 'merge' },
    }),
    { now: NOW },
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM17: manual-only PR with renewed needs-review does not merge', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
        { name: 'needs-review', updatedAt: '2026-07-01T09:00:00.000Z' },
      ],
      projectManagerState: { headSha: 'abc123', readySince: READY_9H },
      projectManagerReview: { decision: 'merge' },
    }),
    { now: NOW },
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM17b: manual-only PR with undated needs-review does not merge', () => {
  // gh pr view --json labels omits label timestamps in production, so an
  // undated needs-review must be treated as active and block direct merge.
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
        'needs-review',
      ],
      projectManagerState: { headSha: 'abc123', readySince: READY_9H },
      projectManagerReview: { decision: 'merge' },
    }),
    { now: NOW },
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM18: failed fix-review posts deduped @claude escalation', () => {
  const action = decidePrAction(
    pr({
      runs: {
        fixReview: {
          latest: {
            conclusion: 'failure',
            databaseId: 123,
            url: 'https://example.test/actions/runs/123',
          },
        },
      },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'claude-escalation');
  assert.match(action.actions[0].body, /@claude fix this workflow failure/);
});

test('PM18a: rebase summary parser separates failed, not-pushed, and no-op outcomes', () => {
  const failed = parseRebaseSummaryComment(
    rebaseSummary({ heading: 'Rebase failed', run: 501 }),
  );
  const notPushed = parseRebaseSummaryComment(
    rebaseSummary({
      heading: 'Validation failed - rebased branch not pushed',
      run: 502,
    }),
  );
  const noop = parseRebaseSummaryComment(
    rebaseSummary({
      heading: 'Rebase complete',
      run: 503,
      extra: ['- Pushed: no (no changes after rebase)'],
    }),
  );

  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.conclusion, 'failure');
  assert.equal(notPushed.outcome, 'validation_failed_not_pushed');
  assert.equal(notPushed.conclusion, 'failure');
  assert.equal(noop.outcome, 'noop');
  assert.equal(noop.noop, true);
});

test('PM18b: fix-review summary parser separates no-op, failures, and cancellation', () => {
  assert.equal(
    parseFixReviewSummaryComment(
      fixReviewSummary({ heading: 'No changes needed', run: 601 }),
    ).outcome,
    'noop',
  );
  assert.equal(
    parseFixReviewSummaryComment(
      fixReviewSummary({
        heading: 'Validation failed - fixes not pushed',
        run: 602,
      }),
    ).outcome,
    'validation_failed_not_pushed',
  );
  assert.equal(
    parseFixReviewSummaryComment(
      fixReviewSummary({ heading: 'Push rejected (push failed)', run: 603 }),
    ).outcome,
    'push_rejected',
  );
  assert.equal(
    parseFixReviewSummaryComment(
      fixReviewSummary({ heading: 'Review fix failed', run: 604 }),
    ).outcome,
    'failed',
  );
  assert.equal(
    parseFixReviewSummaryComment(
      fixReviewSummary({ heading: 'Review fix cancelled', run: 605 }),
    ).outcome,
    'cancelled',
  );
});

test('PM18c: live-shaped rebase failure escalates instead of repeating /rebase', () => {
  const plan = buildPlan(
    {
      now: NOW,
      openPrCount: 6,
      openIssueCount: 0,
      openPullRequests: [
        pr({
          number: 507,
          title: 'ci(workflows): audit automation-created PRs',
          codeReview: { stale: true },
          headCommittedAt: OLD_HEAD,
          checkStatus: { status: 'passed' },
          comments: [rebaseSummary({ heading: 'Rebase failed', run: 701 })],
        }),
      ],
      workflowRuns: [
        {
          workflow: 'rebase-pr.yml',
          databaseId: 701,
          displayTitle: 'ci(workflows): audit automation-created PRs',
          status: 'completed',
          conclusion: 'success',
          updatedAt: '2026-07-01T09:31:00.000Z',
          url: 'https://example.test/actions/runs/701',
        },
      ],
    },
    { now: NOW },
  );

  assert.equal(plan.decisions[0].action, 'claude-escalation');
  assert.match(plan.decisions[0].reason, /rebase-pr\.yml failed/);
  assert.equal(plan.actions[0].body.includes('@claude fix'), true);
  assert.equal(
    plan.actions.some((action) => action.body === '/rebase'),
    false,
  );
});

test('PM18d: validation-failed rebase summary escalates instead of repeating /rebase', () => {
  const hydrated = attachRepairRunsToPullRequest(
    pr({
      codeReview: { stale: true },
      headCommittedAt: OLD_HEAD,
      checkStatus: { status: 'passed' },
      comments: [
        rebaseSummary({
          heading: 'Validation failed - rebased branch not pushed',
          run: 702,
        }),
      ],
    }),
    [],
  );
  const action = decidePrAction(hydrated, { now: NOW });

  assert.equal(
    hydrated.runs.rebasePr.latest.outcome,
    'validation_failed_not_pushed',
  );
  assert.equal(action.actionKey, 'claude-escalation');
});

test('PM18e: live-shaped fix-review failure escalates instead of repeating /fix-review', () => {
  const plan = buildPlan(
    {
      now: NOW,
      openPrCount: 6,
      openIssueCount: 0,
      openPullRequests: [
        pr({
          number: 489,
          title: 'workflow repair',
          labels: ['ai-review-concerns'],
          checkStatus: { status: 'passed' },
          comments: [
            fixReviewSummary({
              heading: 'Validation failed - fixes not pushed',
              run: 801,
            }),
          ],
        }),
      ],
      workflowRuns: [],
    },
    { now: NOW },
  );

  assert.equal(plan.decisions[0].action, 'claude-escalation');
  assert.equal(
    plan.actions.some((action) => action.body === '/fix-review'),
    false,
  );
});

test('PM18f: active same-head fix-review run suppresses another /fix-review', () => {
  const plan = buildPlan(
    {
      now: NOW,
      openPrCount: 6,
      openIssueCount: 0,
      openPullRequests: [
        pr({
          title: 'review-blocked feature',
          labels: ['ai-review-concerns'],
          checkStatus: { status: 'passed' },
        }),
      ],
      workflowRuns: [
        {
          workflow: 'fix-review.yml',
          displayTitle: 'review-blocked feature',
          status: 'in_progress',
          conclusion: '',
          updatedAt: '2026-07-01T09:45:00.000Z',
        },
      ],
    },
    { now: NOW },
  );

  assert.equal(plan.decisions[0].action, 'none');
  assert.match(plan.decisions[0].reason, /already active/);
  assert.equal(plan.actions.length, 0);
});

test('PM18g: repeated cancelled fix-review runs escalate after threshold', () => {
  const plan = buildPlan(
    {
      now: NOW,
      openPrCount: 6,
      openIssueCount: 0,
      openPullRequests: [
        pr({
          title: 'cancelled review fix',
          labels: ['ai-review-concerns'],
          checkStatus: { status: 'passed' },
        }),
      ],
      workflowRuns: [
        {
          workflow: 'fix-review.yml',
          databaseId: 901,
          displayTitle: 'cancelled review fix',
          status: 'completed',
          conclusion: 'cancelled',
          updatedAt: '2026-07-01T09:00:00.000Z',
        },
        {
          workflow: 'fix-review.yml',
          databaseId: 902,
          displayTitle: 'cancelled review fix',
          status: 'completed',
          conclusion: 'cancelled',
          updatedAt: '2026-07-01T09:30:00.000Z',
        },
      ],
    },
    { now: NOW },
  );

  assert.equal(plan.decisions[0].action, 'claude-escalation');
});

test('PM18h: recent duplicate command comments suppress command reposts', () => {
  const action = decidePrAction(
    pr({
      mergeable: 'CONFLICTING',
      comments: [comment('/rebase')],
    }),
    { now: NOW },
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM18h2: recent /rebase --force comments suppress project-manager rebase reposts', () => {
  const action = decidePrAction(
    pr({
      mergeable: 'CONFLICTING',
      comments: [comment('/rebase --force')],
    }),
    { now: NOW },
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM18i: project-manager summary reports pressure, escalations, and schedule gap', () => {
  const plan = buildPlan(
    {
      now: NOW,
      openPrCount: 6,
      openIssueCount: 0,
      openPullRequests: [
        pr({
          number: 560,
          title: 'deps rebase',
          codeReview: { stale: true },
          headCommittedAt: OLD_HEAD,
          checkStatus: { status: 'passed' },
          comments: [rebaseSummary({ heading: 'Rebase failed', run: 1001 })],
        }),
        readyPr({
          number: 561,
          updatedAt: '2026-07-01T08:00:00.000Z',
        }),
      ],
      workflowRuns: [
        {
          workflow: 'project-manager.yml',
          status: 'completed',
          conclusion: 'success',
          createdAt: '2026-07-01T08:00:00.000Z',
          updatedAt: '2026-07-01T08:10:00.000Z',
        },
        {
          workflow: 'project-manager.yml',
          status: 'completed',
          conclusion: 'success',
          createdAt: '2026-07-01T10:00:00.000Z',
          updatedAt: '2026-07-01T10:05:00.000Z',
        },
      ],
    },
    { now: NOW },
  );

  assert.equal(plan.summary.prsInspected, 2);
  assert.equal(plan.summary.priorFailedRepairs, 1);
  assert.equal(plan.summary.escalationsPlanned, 1);
  assert.equal(plan.summary.readyPrs, 1);
  assert.equal(plan.summary.projectManagerSchedule.latestGapHours, 2);
  assert.ok(plan.summary.nextLowLoadWorkflowIfPressureDrops);
});

test('PM18j: human workflow names still attach active repair runs', () => {
  const plan = buildPlan(
    {
      now: NOW,
      openPrCount: 6,
      openIssueCount: 0,
      openPullRequests: [
        pr({
          title: 'review-blocked feature',
          labels: ['ai-review-concerns'],
          checkStatus: { status: 'passed' },
        }),
      ],
      workflowRuns: [
        {
          workflowName: 'Fix Review',
          displayTitle: 'Fix Review PR #42 @ abc123',
          status: 'queued',
          conclusion: '',
          updatedAt: '2026-07-01T09:45:00.000Z',
        },
      ],
    },
    { now: NOW },
  );

  assert.equal(plan.decisions[0].action, 'none');
  assert.match(plan.decisions[0].reason, /already active/);
  assert.equal(plan.summary.activeRepairRuns['fix-review.yml'], 1);
});

test('PM18k: newer live run supersedes stale repair summary', () => {
  const hydrated = attachRepairRunsToPullRequest(
    pr({
      comments: [
        fixReviewSummary({
          heading: 'Validation failed - fixes not pushed',
          run: 1101,
        }),
      ],
    }),
    [
      {
        workflowName: 'Fix Review',
        databaseId: 1102,
        displayTitle: 'Fix Review PR #42 @ abc123',
        status: 'completed',
        conclusion: 'success',
        updatedAt: '2026-07-01T09:45:00.000Z',
        url: 'https://example.test/actions/runs/1102',
      },
    ],
  );

  assert.equal(hydrated.runs.fixReview.latest.databaseId, 1102);
  assert.equal(hydrated.runs.fixReview.latest.conclusion, 'success');
});

test('PM18l: flow checks-failed label falls back when rollup is unknown', () => {
  const action = decidePrAction(
    pr({
      labels: ['flow/checks-failed'],
      checkStatus: { status: 'unknown' },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'fix');
  assert.equal(action.actions[0].body, '/fix');
});

test('PM18m: command comments without timestamps do not suppress forever', () => {
  const action = decidePrAction(
    pr({
      mergeable: 'CONFLICTING',
      comments: [comment('/rebase', { createdAt: '', updatedAt: '' })],
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'rebase');
  assert.equal(action.actions[0].body, '/rebase');
});

test('PM18n: schedule health canonicalizes workflow names and paths', () => {
  const health = scheduleHealth(
    {
      workflowRuns: [
        {
          workflowName: 'Project Manager',
          createdAt: '2026-07-01T08:00:00.000Z',
          updatedAt: '2026-07-01T08:05:00.000Z',
        },
        {
          path: '.github/workflows/project-manager.yml',
          createdAt: '2026-07-01T10:00:00.000Z',
          updatedAt: '2026-07-01T10:05:00.000Z',
        },
      ],
    },
    'project-manager.yml',
  );

  assert.equal(health.observedRuns, 2);
  assert.equal(health.latestGapHours, 2);
});

test('PM18o: summary exposes unknown checks and label fallbacks', () => {
  const plan = buildPlan(
    {
      now: NOW,
      openPrCount: 6,
      openIssueCount: 0,
      openPullRequests: [
        pr({
          number: 1201,
          labels: ['flow/checks-failed'],
          checkStatus: { status: 'unknown' },
        }),
        pr({
          number: 1202,
          checkStatus: { status: 'unknown' },
          updatedAt: '2026-07-01T08:00:00.000Z',
        }),
      ],
      workflowRuns: [
        {
          workflowName: 'Rebase PR',
          displayTitle: 'Rebase PR #999',
          status: 'in_progress',
          updatedAt: '2026-07-01T09:50:00.000Z',
        },
      ],
    },
    { now: NOW },
  );

  assert.equal(plan.summary.checksFailedLabelFallbacks, 1);
  assert.equal(plan.summary.unknownCheckStatus, 1);
  assert.equal(plan.summary.activeRepairRuns['rebase-pr.yml'], 1);
});

test('PM18p: newer non-success run does not mask a failed repair summary', () => {
  const hydrated = attachRepairRunsToPullRequest(
    pr({
      comments: [
        fixReviewSummary({
          heading: 'Validation failed - fixes not pushed',
          run: 1101,
        }),
      ],
    }),
    [
      {
        workflowName: 'Fix Review',
        databaseId: 1102,
        displayTitle: 'Fix Review PR #42 @ abc123',
        status: 'completed',
        conclusion: 'cancelled',
        updatedAt: '2026-07-01T09:45:00.000Z',
        url: 'https://example.test/actions/runs/1102',
      },
    ],
  );

  assert.equal(hydrated.runs.fixReview.latest.databaseId, '1101');
  assert.equal(hydrated.runs.fixReview.latest.conclusion, 'failure');
});

test('PM19: issue queue skips linked PR, active fix, and terminal labels', () => {
  assert.equal(safeIssueForFix(issue()), true);
  assert.equal(safeIssueForFix(issue({ body: 'Fixes #123' })), false);
  assert.equal(safeIssueForFix(issue({ activeFixRun: true })), false);
  assert.equal(safeIssueForFix(issue({ labels: ['fixed'] })), false);
});

test('PM19d: triage-failed is a recovery path, not a terminal label', () => {
  // Issues parked by catch-up after repeated triage failures must stay
  // reachable by the PM issue /fix route (which does not require triaged) —
  // parking with needs-review instead is what permanently stranded #771.
  assert.equal(safeIssueForFix(issue({ labels: ['triage-failed'] })), true);
  assert.equal(safeIssueForFix(issue({ labels: ['needs-review'] })), false);
});

test('PM19c: issue queue never targets umbrella/tracking issues', () => {
  assert.equal(
    safeIssueForFix(issue({ title: '[todo-backlog] audit-fix backlog (AFX)' })),
    false,
  );
  assert.equal(
    safeIssueForFix(
      issue({ title: '[claude-health] CI Claude Issue Tracker' }),
    ),
    false,
  );
  assert.equal(safeIssueForFix(issue({ labels: ['backlog'] })), false);
  assert.equal(
    safeIssueForFix(issue({ body: 'Umbrella tracking issue for the items' })),
    false,
  );
});

test('PM19b: issue queue retries /fix after cooldown, capped at max attempts', () => {
  const now = '2026-07-01T12:00:00.000Z';
  const oldFix = { body: '/fix', createdAt: '2026-07-01T01:00:00.000Z' };
  const recentFix = { body: '/fix', createdAt: '2026-07-01T11:30:00.000Z' };
  assert.equal(safeIssueForFix(issue({ comments: [oldFix] }), { now }), true);
  assert.equal(
    safeIssueForFix(issue({ comments: [recentFix] }), { now }),
    false,
  );
  assert.equal(
    safeIssueForFix(issue({ comments: [{ body: '/fix' }] }), { now }),
    false,
  );
  assert.equal(
    safeIssueForFix(issue({ comments: [oldFix, oldFix, oldFix] }), { now }),
    false,
  );
});

const BLOCKED_96H_AGO = '2026-06-27T10:00:00.000Z';

test('PM31: first sighting of a blocking label starts the blocked clock', () => {
  const action = decidePrAction(
    pr({ labels: ['needs-review'], checkStatus: { status: 'passed' } }),
    { now: NOW },
  );
  assert.equal(action.type, 'upsert-pr-state');
  assert.equal(action.state.lastAction, 'blocked-clock');
  assert.equal(action.state.blockedSince, NOW);
});

test('PM32: blocked PR escalates once after 72h with comment and digest', () => {
  const blocked = pr({
    labels: ['needs-review'],
    checkStatus: { status: 'passed' },
    projectManagerState: { headSha: 'abc123', blockedSince: BLOCKED_96H_AGO },
  });
  const action = decidePrAction(blocked, { now: NOW });
  assert.equal(action.actionKey, 'blocked-escalation');
  const keys = action.actions.map((entry) => entry.actionKey ?? entry.type);
  assert.deepEqual(keys, [
    'blocked-escalation',
    'attention-digest',
    'attention-digest-entry',
    'upsert-pr-state',
  ]);
  const patch = action.actions.at(-1);
  assert.equal(patch.state.blockedEscalatedAt, NOW);
});

test('PM33: already-escalated blocked PR does not re-escalate', () => {
  const action = decidePrAction(
    pr({
      labels: ['needs-review'],
      checkStatus: { status: 'passed' },
      projectManagerState: {
        headSha: 'abc123',
        blockedSince: BLOCKED_96H_AGO,
        blockedEscalatedAt: '2026-06-30T10:00:00.000Z',
      },
    }),
    { now: NOW },
  );
  assert.equal(action, null);
});

test('PM34: deps-review-manual redispatches dependency review once before escalating', () => {
  const base = {
    labels: ['deps-review-manual'],
    checkStatus: { status: 'passed' },
  };
  const first = decidePrAction(
    pr({
      ...base,
      projectManagerState: { headSha: 'abc123', blockedSince: BLOCKED_96H_AGO },
    }),
    { now: NOW },
  );
  assert.equal(first.actionKey, 'deps-review-redispatch');
  const dispatch = first.actions.find(
    (entry) => entry.type === 'dispatch-workflow',
  );
  assert.equal(dispatch.workflow, 'dependency-review.yml');

  const second = decidePrAction(
    pr({
      ...base,
      projectManagerState: {
        headSha: 'abc123',
        blockedSince: BLOCKED_96H_AGO,
        depsReviewRedispatchedAt: '2026-06-30T10:00:00.000Z',
      },
    }),
    { now: NOW },
  );
  assert.equal(second.actionKey, 'blocked-escalation');
});

test('PM36: duplicate automation PRs are flagged once in the attention digest', () => {
  const older = pr({
    number: 40,
    title: 'chore: audit fixes',
    headRefName: 'claude-audit-fix-1',
    createdAt: '2026-06-28T10:00:00.000Z',
    url: 'https://example.test/pull/40',
  });
  const newer = pr({
    number: 41,
    title: 'chore: audit fixes',
    headRefName: 'claude-audit-fix-2',
    createdAt: '2026-06-30T10:00:00.000Z',
  });
  const human = pr({
    number: 43,
    title: 'chore: audit fixes',
    headRefName: 'feature/manual-work',
  });

  const actions = duplicateAutomationPrActions([older, newer, human], NOW);
  const entry = actions.find(
    (action) => action.actionKey === 'attention-digest-entry',
  );
  assert.match(entry.body, /PR #40 appears superseded by #41/);
  const patch = actions.find((action) => action.type === 'upsert-pr-state');
  assert.equal(patch.number, 40);
  assert.equal(patch.state.duplicateFlaggedAt, NOW);

  // Already-flagged duplicate stays silent.
  const flagged = {
    ...older,
    projectManagerState: {
      headSha: 'abc123',
      duplicateFlaggedAt: '2026-06-30T12:00:00.000Z',
    },
  };
  assert.deepEqual(duplicateAutomationPrActions([flagged, newer], NOW), []);
});

test('PM37: cancelled CI run is re-run once per head before /fix', () => {
  const cancelledRun = {
    databaseId: 555,
    workflowName: 'CI',
    status: 'completed',
    conclusion: 'cancelled',
    headSha: 'abc123',
    createdAt: '2026-07-01T09:30:00.000Z',
  };

  const first = decidePrAction(pr({ checkStatus: { status: 'failed' } }), {
    now: NOW,
    workflowRuns: [cancelledRun],
  });
  assert.equal(first.actionKey, 'ci-rerun');
  const rerun = first.actions.find(
    (entry) => entry.type === 'rerun-workflow-run',
  );
  assert.equal(rerun.runId, '555');

  const second = decidePrAction(
    pr({
      checkStatus: { status: 'failed' },
      projectManagerState: {
        headSha: 'abc123',
        ciRerunAt: '2026-07-01T09:40:00.000Z',
      },
    }),
    { now: NOW, workflowRuns: [cancelledRun] },
  );
  assert.equal(second.actionKey, 'fix');

  const genuineFailure = decidePrAction(
    pr({ checkStatus: { status: 'failed' } }),
    {
      now: NOW,
      workflowRuns: [{ ...cancelledRun, conclusion: 'failure' }],
    },
  );
  assert.equal(genuineFailure.actionKey, 'fix');
});

test('PM38: flow/review-failed joins the blocked-escalation clock and digest', () => {
  const clock = decidePrAction(
    pr({ labels: ['flow/review-failed'], checkStatus: { status: 'passed' } }),
    { now: NOW },
  );
  assert.equal(clock.type, 'upsert-pr-state');
  assert.equal(clock.state.blockedSince, NOW);

  const escalation = decidePrAction(
    pr({
      labels: ['flow/review-failed'],
      checkStatus: { status: 'passed' },
      projectManagerState: { headSha: 'abc123', blockedSince: BLOCKED_96H_AGO },
    }),
    { now: NOW },
  );
  assert.equal(escalation.actionKey, 'blocked-escalation');
});

test('PM35: do-not-merge silences the blocked escalation entirely', () => {
  const action = decidePrAction(
    pr({
      labels: ['needs-review', 'do-not-merge'],
      checkStatus: { status: 'passed' },
      projectManagerState: { headSha: 'abc123', blockedSince: BLOCKED_96H_AGO },
    }),
    { now: NOW },
  );
  assert.equal(action, null);
});

test('PM state comment round-trips blocked/escalation timestamps', () => {
  const state = {
    headSha: 'abc123',
    readySince: NOW,
    lastAction: 'blocked-escalation',
    lastActionAt: NOW,
    directMergeReview: 'not-run',
    directMergeReviewAt: '',
    workflowIssueNumber: '7',
    workflowIssueUrl: 'https://example.test/issues/7',
    blockedSince: BLOCKED_96H_AGO,
    blockedEscalatedAt: NOW,
    depsReviewRedispatchedAt: OLD_HEAD,
    duplicateFlaggedAt: READY_2H,
    cooldowns: { rebase: READY_2H, 'blocked-escalation': NOW },
  };
  const parsed = parseStateComment(renderStateBody(state));
  assert.equal(parsed.blockedSince, BLOCKED_96H_AGO);
  assert.equal(parsed.blockedEscalatedAt, NOW);
  assert.equal(parsed.depsReviewRedispatchedAt, OLD_HEAD);
  assert.equal(parsed.duplicateFlaggedAt, READY_2H);
});

test('PM20: low-load dispatches exactly one eligible PR-producing workflow', () => {
  const plan = buildPlan({
    openPrCount: 1,
    openIssueCount: 1,
    openPullRequests: [],
    openIssues: [],
    activeRuns: [],
  });

  assert.equal(plan.route, 'low-load');
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].type, 'dispatch-workflow');
});

test('PM20b: low-load rotates to the oldest cooldown-complete workflow', () => {
  const proactive = PR_PRODUCER_REGISTRY.filter(
    (entry) => entry.category === 'proactive',
  );
  const newer = proactive[0];
  const older = proactive[1];
  const workflowLastRuns = Object.fromEntries(
    proactive.map((entry) => [entry.workflow, '2026-01-05T00:00:00.000Z']),
  );
  const plan = buildPlan({
    openPrCount: 1,
    openIssueCount: 1,
    openPullRequests: [],
    openIssues: [],
    workflowLastRuns: {
      ...workflowLastRuns,
      [newer.workflow]: '2026-01-02T00:00:00.000Z',
      [older.workflow]: '2026-01-01T00:00:00.000Z',
    },
  });

  assert.equal(plan.actions[0].workflow, older.workflow);
});

test('PM21: low-load skips active or duplicate-pending PR-producing workflow', () => {
  const first = PR_PRODUCER_REGISTRY.find(
    (entry) => entry.category === 'proactive',
  );
  const plan = buildPlan({
    openPrCount: 1,
    openIssueCount: 1,
    openPullRequests: [
      {
        title: first.dedupe.titlePrefix,
      },
    ],
    openIssues: [],
    activeRuns: [
      {
        workflow: first.workflow,
        status: 'in_progress',
      },
    ],
  });

  assert.equal(plan.actions.length, 1);
  assert.notEqual(plan.actions[0].workflow, first.workflow);
});

test('PM22: registry coverage catches missing PR-producing workflows', () => {
  const workflowsDir = path.join(__dirname, '..', '..');
  const missing = registryCoverage(detectPrProducingWorkflows(workflowsDir));

  assert.deepEqual(missing, []);
});

test('PM23: dry-run plans mutations without executing them', () => {
  const plan = buildPlan({
    now: NOW,
    openPrCount: 6,
    openIssueCount: 0,
    openPullRequests: [pr({ checkStatus: { status: 'failed' } })],
  });

  assert.equal(plan.route, 'prs');
  assert.equal(plan.actions[0].type, 'comment');
  assert.equal(plan.actions[0].body, '/fix');
});

test('PM24: stalled ready PR does not re-fire direct-merge within cooldown', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/finalizer-dispatched',
      ],
      projectManagerState: {
        headSha: 'abc123',
        readySince: READY_2H,
        cooldowns: { 'direct-merge': NOW },
      },
    }),
    { now: NOW },
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM25: persisted directMergeReview decision is consulted without a live review', () => {
  const action = decidePrAction(
    readyPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/finalizer-dispatched',
      ],
      projectManagerState: {
        headSha: 'abc123',
        readySince: READY_2H,
        directMergeReview: { decision: 'merge', reason: 'safe' },
      },
    }),
    { now: NOW },
  );

  assert.equal(action.actionKey, 'direct-merge');
  assert(actionTypes(action).includes('merge-pr'));
});

const ENFORCE = { now: NOW, alignmentMode: 'enforce' };

function alignmentPr(overrides = {}) {
  return readyPr({
    labels: ['ai-review-passed', 'security-review-passed', 'flow/manual-only'],
    headRefName: 'claude-gsd-planning-execute-260701',
    files: [{ path: 'src/lib/example.ts' }],
    createdAt: '2026-07-01T06:00:00.000Z',
    projectManagerState: { headSha: 'abc123', readySince: READY_2H },
    ...overrides,
  });
}

test('PM39: enforce mode reviews a fresh ready manual-only PR without age-out', () => {
  const action = decidePrAction(alignmentPr(), ENFORCE);

  assert.equal(action.type, 'direct-merge-review-required');
  assert.equal(action.actionKey, 'alignment-review');
  assert.equal(action.alignmentCtx.prClass, 'gsd-execution');
  assert.equal(action.readySince, READY_2H);
});

test('PM39b: off mode keeps the approval-or-8h gate for the same PR', () => {
  const action = decidePrAction(alignmentPr(), { now: NOW });

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM40: enforce merge verdict on a non-workflow PR direct-merges', () => {
  const action = decidePrAction(
    alignmentPr({ projectManagerReview: { decision: 'merge', reason: 'ok' } }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'manual-direct-merge');
  assert(actionTypes(action).includes('merge-pr'));
});

test('PM41: enforce merge verdict on a .github PR opens a veto window instead of merging', () => {
  const action = decidePrAction(
    alignmentPr({
      files: [{ path: '.github/workflows/audit-auto-prs.yml' }],
      projectManagerReview: { decision: 'merge', reason: 'ok' },
    }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'alignment-veto');
  assert(!actionTypes(action).includes('merge-pr'));
  const patch = action.actions.find((sub) => sub.type === 'upsert-pr-state');
  assert.equal(patch.state.alignmentVetoExpiresAt, '2026-07-01T14:00:00.000Z');
  const notice = action.actions.find((sub) => sub.type === 'comment');
  assert(notice.body.includes('veto window'));
});

test('PM42: stored merge verdict merges after the veto window expires', () => {
  const action = decidePrAction(
    alignmentPr({
      files: [{ path: '.github/workflows/audit-auto-prs.yml' }],
      projectManagerState: {
        headSha: 'abc123',
        readySince: READY_9H,
        directMergeReview: 'merge',
        alignmentVetoExpiresAt: '2026-07-01T09:00:00.000Z',
      },
    }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'manual-direct-merge');
  assert(actionTypes(action).includes('merge-pr'));
});

test('PM43: stored merge verdict waits while the veto window is open', () => {
  const action = decidePrAction(
    alignmentPr({
      files: [{ path: '.github/workflows/audit-auto-prs.yml' }],
      projectManagerState: {
        headSha: 'abc123',
        readySince: READY_2H,
        directMergeReview: 'merge',
        alignmentVetoExpiresAt: '2026-07-01T13:00:00.000Z',
      },
    }),
    ENFORCE,
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM43b: do-not-merge during the veto window blocks the merge', () => {
  const action = decidePrAction(
    alignmentPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
        'do-not-merge',
      ],
      files: [{ path: '.github/workflows/audit-auto-prs.yml' }],
      projectManagerState: {
        headSha: 'abc123',
        readySince: READY_9H,
        directMergeReview: 'merge',
        alignmentVetoExpiresAt: '2026-07-01T09:00:00.000Z',
      },
    }),
    ENFORCE,
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM44: request_fixes posts findings and /fix-review and counts the round', () => {
  const action = decidePrAction(
    alignmentPr({
      projectManagerReview: {
        decision: 'request_fixes',
        reason: 'scope creep',
        findings: [
          {
            title: 'Unrelated refactor',
            detail: 'touches helpers outside the plan',
            suggested_action: 'revert the extra hunks',
          },
        ],
      },
    }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'alignment-fix');
  const bodies = action.actions
    .filter((sub) => sub.type === 'comment')
    .map((sub) => sub.body);
  assert(bodies.some((body) => body.includes('Unrelated refactor')));
  assert(bodies.includes('/fix-review'));
  const patch = action.actions.find((sub) => sub.type === 'upsert-pr-state');
  assert.equal(patch.state.alignmentFixRounds, 1);
  assert.equal(patch.state.directMergeReview, 'request_fixes');
});

test('PM44b: fix rounds survive a head change so the cap is per PR', () => {
  const action = decidePrAction(
    alignmentPr({
      projectManagerState: {
        headSha: 'old-head',
        readySince: READY_2H,
        alignmentFixRounds: 2,
      },
      projectManagerReview: { decision: 'request_fixes', reason: 'drift' },
    }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'alignment-fix');
  const patch = action.actions.find((sub) => sub.type === 'upsert-pr-state');
  assert.equal(patch.state.alignmentFixRounds, 3);
});

test('PM45: request_fixes at the round cap escalates instead of looping', () => {
  const action = decidePrAction(
    alignmentPr({
      projectManagerState: {
        headSha: 'abc123',
        readySince: READY_2H,
        alignmentFixRounds: 3,
      },
      projectManagerReview: { decision: 'request_fixes', reason: 'drift' },
    }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'alignment-escalation');
  const issue = action.actions.find(
    (sub) => sub.type === 'create-or-reuse-issue',
  );
  assert.deepEqual(issue.labels, ['pm-escalation']);
  const bodies = action.actions
    .filter((sub) => sub.type === 'comment')
    .map((sub) => sub.body);
  assert(!bodies.includes('/fix-review'));
});

test('PM46: hold verdict escalates once with mention and issue, then waits', () => {
  const held = alignmentPr({
    projectManagerReview: {
      decision: 'hold',
      reason: 'conflicts with roadmap direction',
      risks: ['duplicates planned phase work'],
      required_human_action: 'Decide whether to keep the PR',
    },
  });
  const action = decidePrAction(held, ENFORCE);

  assert.equal(action.actionKey, 'alignment-escalation');
  const mention = action.actions.find((sub) => sub.type === 'comment');
  assert(mention.body.includes('@kostua16'));
  assert(mention.body.includes('conflicts with roadmap direction'));
  const patch = action.actions.find((sub) => sub.type === 'upsert-pr-state');
  assert.equal(patch.state.alignmentEscalatedAt, NOW);

  const repeat = decidePrAction(
    alignmentPr({
      projectManagerState: {
        headSha: 'abc123',
        readySince: READY_2H,
        directMergeReview: 'hold',
        alignmentEscalatedAt: NOW,
      },
    }),
    ENFORCE,
  );
  assert.equal(repeat?.actionKey ?? 'none', 'none');
});

test('PM47: protected merge-authority paths never auto-merge, even on merge verdict', () => {
  const action = decidePrAction(
    alignmentPr({
      files: [{ path: '.github/workflows/scripts/project-manager.cjs' }],
      projectManagerReview: { decision: 'merge', reason: 'looks fine' },
    }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'alignment-escalation');
  assert(!actionTypes(action).includes('merge-pr'));
});

test('PM47b: protected merge-authority paths never auto-merge even with maintainer approval', () => {
  const action = decidePrAction(
    alignmentPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
        'maintainer-approved',
      ],
      files: [{ path: '.github/workflows/policy.json' }],
      projectManagerReview: {
        decision: 'merge',
        reason: 'approved by maintainer',
      },
    }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'alignment-escalation');
  assert(!actionTypes(action).includes('merge-pr'));
});

test('PM48: creation-time automation needs-review does not block the alignment review', () => {
  const action = decidePrAction(
    alignmentPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
        'needs-review',
      ],
      needsReviewLabelEvents: [{ createdAt: '2026-07-01T06:05:00.000Z' }],
    }),
    ENFORCE,
  );

  assert.equal(action?.type, 'direct-merge-review-required');
});

test('PM49: needs-review without label-event evidence keeps blocking (safe default)', () => {
  const action = decidePrAction(
    alignmentPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
        'needs-review',
      ],
      needsReviewLabelEvents: [],
    }),
    ENFORCE,
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM50: needs-review applied after creation blocks the alignment path', () => {
  const action = decidePrAction(
    alignmentPr({
      labels: [
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
        'needs-review',
      ],
      needsReviewLabelEvents: [
        { createdAt: '2026-07-01T06:05:00.000Z' },
        { createdAt: '2026-07-01T09:00:00.000Z' },
      ],
    }),
    ENFORCE,
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM51: cross-repository PR escalates instead of merging on merge verdict', () => {
  const action = decidePrAction(
    alignmentPr({
      isCrossRepository: true,
      projectManagerReview: { decision: 'merge', reason: 'ok' },
    }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'alignment-escalation');
  assert(!actionTypes(action).includes('merge-pr'));
});

test('PM52: dependabot deps-review-manual goes to alignment review, not /fix-review', () => {
  const depsPr = alignmentPr({
    headRefName: 'dependabot/npm_and_yarn/example-2.0.0',
    labels: ['deps-review-manual', 'flow/manual-only'],
    files: [{ path: 'package-lock.json' }],
  });
  const action = decidePrAction(depsPr, ENFORCE);

  assert.equal(action?.type, 'direct-merge-review-required');
  assert.equal(action.alignmentCtx.prClass, 'dependency');

  const offMode = decidePrAction(depsPr, { now: NOW });
  assert.equal(offMode?.actionKey, 'fix-review');
});

test('PM53: stored request_fixes with a no-op fix-review escalates the disagreement', () => {
  const action = decidePrAction(
    attachRepairRunsToPullRequest(
      alignmentPr({
        projectManagerState: {
          headSha: 'abc123',
          readySince: READY_2H,
          directMergeReview: 'request_fixes',
          lastActionAt: '2026-07-01T08:30:00.000Z',
          alignmentFixRounds: 1,
        },
        comments: [
          fixReviewSummary({ heading: 'No changes needed', head: 'abc123' }),
        ],
      }),
      [],
    ),
    ENFORCE,
  );

  assert.equal(action?.actionKey, 'alignment-escalation');
});

test('PM53b: stored request_fixes waits while the fix round is in flight', () => {
  const action = decidePrAction(
    alignmentPr({
      projectManagerState: {
        headSha: 'abc123',
        readySince: READY_2H,
        directMergeReview: 'request_fixes',
        lastActionAt: '2026-07-01T09:45:00.000Z',
        alignmentFixRounds: 1,
      },
    }),
    ENFORCE,
  );

  assert.equal(action?.actionKey ?? 'none', 'none');
});

test('PM54: apply-phase alignment outcomes mirror the plan-phase decisions', () => {
  const reviewRequired = decidePrAction(alignmentPr(), ENFORCE);
  const merge = alignmentActionsForDecision(reviewRequired.alignmentCtx, {
    decision: 'merge',
    reason: 'aligned',
  });
  assert.equal(merge.actionKey, 'manual-direct-merge');
  assert(merge.actions.some((sub) => sub.type === 'merge-pr'));

  const fixes = alignmentActionsForDecision(reviewRequired.alignmentCtx, {
    decision: 'request_fixes',
    reason: 'drift',
    findings: [{ title: 'x', detail: 'y' }],
  });
  assert.equal(fixes.actionKey, 'alignment-fix');

  const githubCtx = decidePrAction(
    alignmentPr({ files: [{ path: '.github/pr-flow.json' }] }),
    ENFORCE,
  ).alignmentCtx;
  const protectedResult = alignmentActionsForDecision(githubCtx, {
    decision: 'merge',
    reason: 'ok',
  });
  assert.equal(protectedResult.actionKey, 'alignment-escalation');
});

test('PM55: parseReviewJson passes request_fixes through and defaults junk to hold', () => {
  assert.equal(
    parseReviewJson('{"decision":"request_fixes","reason":"drift"}').decision,
    'request_fixes',
  );
  assert.equal(
    parseReviewJson('{"decision":"approve","reason":"typo"}').decision,
    'hold',
  );
  const findings = parseReviewJson(
    '{"decision":"request_fixes","findings":[{"title":"a","detail":"b"}]}',
  ).findings;
  assert.deepEqual(findings, [
    { title: 'a', detail: 'b', suggested_action: '' },
  ]);
});

test('PM56: pickReviewAction selects the oldest ready PR for review', () => {
  const picked = pickReviewAction([
    {
      type: 'direct-merge-review-required',
      number: 2,
      readySince: '2026-07-01T08:00:00.000Z',
    },
    {
      type: 'direct-merge-review-required',
      number: 1,
      readySince: '2026-07-01T02:00:00.000Z',
    },
    { type: 'comment', number: 3 },
  ]);

  assert.equal(picked.number, 1);
});

test('PM57: alignment state fields round-trip through the sticky comment', () => {
  const body = renderStateBody({
    headSha: 'abc123',
    alignmentFixRounds: 2,
    alignmentVetoExpiresAt: '2026-07-01T14:00:00.000Z',
    alignmentEscalatedAt: '2026-07-01T10:00:00.000Z',
  });
  const parsed = parseStateComment(body);

  assert.equal(parsed.alignmentFixRounds, 2);
  assert.equal(parsed.alignmentVetoExpiresAt, '2026-07-01T14:00:00.000Z');
  assert.equal(parsed.alignmentEscalatedAt, '2026-07-01T10:00:00.000Z');
});

test('PM state comment round-trips fix-review and draft escalation fields', () => {
  // normalizeState/makeStatePatch write these fields, but the sticky PR-state
  // comment is the only persistence path — they must survive render → parse or
  // the PM61 round cap and both escalation dedups read back as 0/'' every run.
  const body = renderStateBody({
    headSha: 'abc123',
    fixReviewRounds: 3,
    fixReviewEscalatedAt: '2026-07-01T10:00:00.000Z',
    draftEscalatedAt: '2026-06-29T10:00:00.000Z',
  });
  const parsed = parseStateComment(body);

  assert.equal(parsed.fixReviewRounds, 3);
  assert.equal(parsed.fixReviewEscalatedAt, '2026-07-01T10:00:00.000Z');
  assert.equal(parsed.draftEscalatedAt, '2026-06-29T10:00:00.000Z');
});

test('PM58: alignment classification maps branch prefixes and workflow paths', () => {
  assert.equal(
    classifyPrForAlignment({
      headRefName: 'claude-gsd-planning-execute-1',
    }),
    'gsd-execution',
  );
  assert.equal(
    classifyPrForAlignment({ headRefName: 'claude-audit-fix-1' }),
    'audit-fix',
  );
  assert.equal(
    classifyPrForAlignment({ headRefName: 'dependabot/npm_and_yarn/x' }),
    'dependency',
  );
  assert.equal(
    classifyPrForAlignment({ headRefName: 'claude-fix-issue-9' }),
    'issue-fix',
  );
  assert.equal(
    classifyPrForAlignment({
      headRefName: 'claude-monitor-fix-1',
      files: [{ path: '.github/workflows/ci.yml' }],
    }),
    'workflow-automation',
  );
  assert.equal(classifyPrForAlignment({ headRefName: 'feature' }), 'general');
});

test('PM58b: creation-time needs-review detection tolerates only creation-window events', () => {
  const base = { createdAt: '2026-07-01T06:00:00.000Z' };
  assert.equal(
    creationTimeAutomationNeedsReview({
      ...base,
      needsReviewLabelEvents: [{ createdAt: '2026-07-01T06:10:00.000Z' }],
    }),
    true,
  );
  assert.equal(
    creationTimeAutomationNeedsReview({
      ...base,
      needsReviewLabelEvents: [{ createdAt: '2026-07-01T07:00:00.000Z' }],
    }),
    false,
  );
  assert.equal(
    creationTimeAutomationNeedsReview({ ...base, needsReviewLabelEvents: [] }),
    false,
  );
  assert.equal(creationTimeAutomationNeedsReview(base), false);
});

test('PM59: deriveCheckStatusFromRollup ignores pr-flow/* orchestration statuses', () => {
  // The orchestrator holds pr-flow/ready at "pending" while it waits or loops;
  // counting it as a check deadlocks PM against pr-flow.
  assert.deepEqual(
    deriveCheckStatusFromRollup([
      { context: 'pr-flow/ready', state: 'PENDING' },
      { context: 'pr-flow/finalizer', state: 'PENDING' },
      { name: 'Lint', state: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'Build', state: 'COMPLETED', conclusion: 'SUCCESS' },
    ]),
    { status: 'passed' },
  );
});

test('PM59b: deriveCheckStatusFromRollup is unknown when only pr-flow statuses exist', () => {
  assert.deepEqual(
    deriveCheckStatusFromRollup([
      { context: 'pr-flow/ready', state: 'PENDING' },
    ]),
    { status: 'unknown' },
  );
});

test('PM59c: deriveCheckStatusFromRollup still reports real CI failures', () => {
  const result = deriveCheckStatusFromRollup([
    { context: 'pr-flow/ready', state: 'PENDING' },
    { name: 'Test', state: 'COMPLETED', conclusion: 'FAILURE' },
  ]);
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.failed, ['Test']);
});

test('PM60: ready-but-needs-review PR escalates after 4h instead of 72h', () => {
  const action = decidePrAction(
    pr({
      labels: ['needs-review', 'ai-review-passed', 'security-review-passed'],
      checkStatus: { status: 'passed' },
      projectManagerState: {
        headSha: 'abc123',
        blockedSince: '2026-07-01T04:00:00.000Z', // 6h before NOW
      },
    }),
    { now: NOW },
  );
  assert.equal(action.actionKey, 'blocked-escalation');
});

test('PM60b: ready-but-needs-review PR does not escalate before 4h', () => {
  const action = decidePrAction(
    pr({
      labels: ['needs-review', 'ai-review-passed', 'security-review-passed'],
      checkStatus: { status: 'passed' },
      projectManagerState: {
        headSha: 'abc123',
        blockedSince: '2026-07-01T08:00:00.000Z', // 2h before NOW
      },
    }),
    { now: NOW },
  );
  assert.notEqual(action?.actionKey, 'blocked-escalation');
});

test('PM60c: non-ready blocked PR keeps the 72h escalation window', () => {
  const action = decidePrAction(
    pr({
      labels: ['needs-review'],
      checkStatus: { status: 'passed' },
      projectManagerState: {
        headSha: 'abc123',
        blockedSince: '2026-06-30T10:00:00.000Z', // 24h before NOW
      },
    }),
    { now: NOW },
  );
  assert.notEqual(action?.actionKey, 'blocked-escalation');
});

test('PM61: /fix-review increments the per-head round counter', () => {
  const action = decidePrAction(
    pr({
      labels: ['ai-review-concerns'],
      checkStatus: { status: 'passed' },
    }),
    { now: NOW },
  );
  assert.equal(action.actionKey, 'fix-review');
  const patch = action.actions.at(-1);
  assert.equal(patch.state.fixReviewRounds, 1);
});

test('PM61b: fix-review round cap stops the loop and escalates once', () => {
  const blocked = pr({
    labels: ['ai-review-concerns'],
    checkStatus: { status: 'passed' },
    projectManagerState: { headSha: 'abc123', fixReviewRounds: 3 },
  });
  const action = decidePrAction(blocked, { now: NOW });
  assert.equal(action.actionKey, 'fix-review-escalation');
  const keys = action.actions.map((entry) => entry.actionKey ?? entry.type);
  assert.deepEqual(keys, [
    'fix-review-escalation',
    'attention-digest',
    'attention-digest-entry',
    'upsert-pr-state',
  ]);
  const patch = action.actions.at(-1);
  assert.equal(patch.state.fixReviewEscalatedAt, NOW);

  const already = decidePrAction(
    pr({
      labels: ['ai-review-concerns'],
      checkStatus: { status: 'passed' },
      projectManagerState: {
        headSha: 'abc123',
        fixReviewRounds: 3,
        fixReviewEscalatedAt: NOW,
      },
    }),
    { now: NOW },
  );
  assert.notEqual(already?.actionKey, 'fix-review-escalation');
  assert.notEqual(already?.actionKey, 'fix-review');
});

test('PM61c: a current-head fix-review no-op suppresses further /fix-review and escalates', () => {
  const blocked = pr({
    labels: ['ai-review-concerns'],
    checkStatus: { status: 'passed' },
    fixReview: { latest: { noop: true, outcome: 'noop', headSha: 'abc123' } },
  });
  const action = decidePrAction(blocked, { now: NOW });
  assert.equal(action.actionKey, 'fix-review-escalation');
  assert.match(action.reason, /No changes needed/);
});

test('PM61d: head change resets the fix-review round counter', () => {
  const action = decidePrAction(
    pr({
      labels: ['ai-review-concerns'],
      checkStatus: { status: 'passed' },
      headRefOid: 'def456',
      projectManagerState: {
        headSha: 'abc123',
        fixReviewRounds: 3,
        fixReviewEscalatedAt: '2026-06-30T10:00:00.000Z',
      },
    }),
    { now: NOW },
  );
  assert.equal(action.actionKey, 'fix-review');
  const patch = action.actions.at(-1);
  assert.equal(patch.state.fixReviewRounds, 1);
});

test('PM62: automation draft older than 3 days escalates once', () => {
  const action = decidePrAction(
    pr({
      isDraft: true,
      headRefName: 'claude-workflow-optimize-docs-drift-123',
      createdAt: '2026-06-26T10:00:00.000Z', // 5 days before NOW
    }),
    { now: NOW },
  );
  assert.equal(action.actionKey, 'draft-escalation');
  const keys = action.actions.map((entry) => entry.actionKey ?? entry.type);
  assert.deepEqual(keys, [
    'draft-escalation',
    'attention-digest',
    'attention-digest-entry',
    'upsert-pr-state',
  ]);
  const patch = action.actions.at(-1);
  assert.equal(patch.state.draftEscalatedAt, NOW);
});

test('PM62b: young or already-escalated automation drafts stay untouched', () => {
  const young = decidePrAction(
    pr({
      isDraft: true,
      headRefName: 'claude-workflow-optimize-docs-drift-123',
      createdAt: '2026-06-30T10:00:00.000Z', // 1 day before NOW
    }),
    { now: NOW },
  );
  assert.notEqual(young?.actionKey, 'draft-escalation');

  const escalated = decidePrAction(
    pr({
      isDraft: true,
      headRefName: 'claude-workflow-optimize-docs-drift-123',
      createdAt: '2026-06-26T10:00:00.000Z',
      projectManagerState: {
        headSha: 'abc123',
        draftEscalatedAt: '2026-06-29T10:00:00.000Z',
      },
    }),
    { now: NOW },
  );
  assert.notEqual(escalated?.actionKey, 'draft-escalation');
});

test('PM62c: human drafts and do-not-merge drafts are never escalated', () => {
  const human = decidePrAction(
    pr({
      isDraft: true,
      headRefName: 'feature/manual-work',
      createdAt: '2026-06-01T10:00:00.000Z',
    }),
    { now: NOW },
  );
  assert.notEqual(human?.actionKey, 'draft-escalation');

  const held = decidePrAction(
    pr({
      isDraft: true,
      headRefName: 'claude-workflow-optimize-docs-drift-123',
      createdAt: '2026-06-01T10:00:00.000Z',
      labels: ['do-not-merge'],
    }),
    { now: NOW },
  );
  assert.notEqual(held?.actionKey, 'draft-escalation');
});

test('PM62d: draft escalation survives a head change (measured from createdAt)', () => {
  const action = decidePrAction(
    pr({
      isDraft: true,
      headRefName: 'claude-workflow-optimize-docs-drift-123',
      headRefOid: 'def456',
      createdAt: '2026-06-26T10:00:00.000Z',
      projectManagerState: {
        headSha: 'abc123',
        draftEscalatedAt: '2026-06-29T10:00:00.000Z',
      },
    }),
    { now: NOW },
  );
  assert.notEqual(action?.actionKey, 'draft-escalation');
});

test('PM63: deriveCheckStatusFromPrChecks classifies via the orchestrator required-check rules', () => {
  const required = [
    { workflow: 'CI', names: ['Lint', 'Build'] },
    { workflow: 'PR Policy', names: ['label-and-validate'] },
  ];
  const passed = deriveCheckStatusFromPrChecks(
    { number: 1 },
    {
      required,
      fetchChecks: () => [
        { name: 'Lint', workflow: 'CI', bucket: 'skipping', state: 'skipped' },
        { name: 'Build', workflow: 'CI', bucket: 'skipping', state: 'skipped' },
        {
          name: 'label-and-validate',
          workflow: 'PR Policy',
          bucket: 'pass',
          state: 'success',
        },
      ],
    },
  );
  assert.equal(passed.status, 'passed');
  assert.equal(passed.source, 'pr-checks');

  const failed = deriveCheckStatusFromPrChecks(
    { number: 1 },
    {
      required,
      fetchChecks: () => [
        { name: 'Lint', workflow: 'CI', bucket: 'fail', state: 'failure' },
      ],
    },
  );
  assert.equal(failed.status, 'failed');

  const unreadable = deriveCheckStatusFromPrChecks(
    { number: 1 },
    { required, fetchChecks: () => [] },
  );
  assert.equal(unreadable.status, 'unknown');
});

test('PM63b: firstKnownCheckStatus prefers the first non-unknown source', () => {
  assert.deepEqual(
    firstKnownCheckStatus(
      { status: 'unknown' },
      { status: 'passed', source: 'rollup' },
    ),
    { status: 'passed', source: 'rollup' },
  );
  assert.deepEqual(
    firstKnownCheckStatus(
      { status: 'failed', source: 'pr-checks' },
      { status: 'passed' },
    ),
    { status: 'failed', source: 'pr-checks' },
  );
  assert.deepEqual(firstKnownCheckStatus({ status: 'unknown' }, undefined), {
    status: 'unknown',
  });
});

test('PM64: a #773-shaped manual-only automation PR reaches the alignment review', () => {
  // fix-issue/audit PR: auto-fix branch, .github/workflows diff, creation-time
  // needs-review, both review passes, checks known via the pr-checks source.
  const action = decidePrAction(
    pr({
      labels: [
        'auto-fix',
        'needs-review',
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
      ],
      headRefName: 'claude-workflow-optimize-auto-pr-audit-123',
      files: [{ path: '.github/workflows/issue-catch-up.yml' }],
      createdAt: '2026-07-01T06:00:00.000Z',
      needsReviewLabelEvents: [{ createdAt: '2026-07-01T06:05:00.000Z' }],
      checkStatus: { status: 'passed', source: 'pr-checks' },
      projectManagerState: { headSha: 'abc123', readySince: READY_2H },
    }),
    ENFORCE,
  );

  assert.equal(action?.type, 'direct-merge-review-required');
});

test('PM64b: merge verdict on the #773 shape opens the .github veto window', () => {
  const action = decidePrAction(
    pr({
      labels: [
        'auto-fix',
        'needs-review',
        'ai-review-passed',
        'security-review-passed',
        'flow/manual-only',
      ],
      headRefName: 'claude-workflow-optimize-auto-pr-audit-123',
      files: [{ path: '.github/workflows/issue-catch-up.yml' }],
      createdAt: '2026-07-01T06:00:00.000Z',
      needsReviewLabelEvents: [{ createdAt: '2026-07-01T06:05:00.000Z' }],
      checkStatus: { status: 'passed', source: 'pr-checks' },
      projectManagerState: { headSha: 'abc123', readySince: READY_2H },
      projectManagerReview: { decision: 'merge', reason: 'aligned with plan' },
    }),
    ENFORCE,
  );

  assert.equal(action.actionKey, 'alignment-veto');
  assert(!actionTypes(action).includes('merge-pr'));
});

test('PM65: failed PR Policy run is re-run once per head before /fix', () => {
  const workflowRuns = [
    {
      workflowName: 'PR Policy',
      path: '.github/workflows/pr-policy.yml',
      headSha: 'abc123',
      status: 'completed',
      conclusion: 'failure',
      databaseId: 777,
      createdAt: '2026-07-01T09:30:00.000Z',
    },
  ];
  const blocked = pr({
    checkStatus: { status: 'failed', failing: ['label-and-validate'] },
  });

  const first = decidePrAction(blocked, { now: NOW, workflowRuns });
  assert.equal(first.actionKey, 'policy-rerun');
  const rerun = first.actions.find(
    (entry) => entry.type === 'rerun-workflow-run',
  );
  assert.equal(rerun.runId, '777');
  const patch = first.actions.at(-1);
  assert.equal(patch.state.policyRerunAt, NOW);

  const second = decidePrAction(
    pr({
      checkStatus: { status: 'failed', failing: ['label-and-validate'] },
      projectManagerState: { headSha: 'abc123', policyRerunAt: NOW },
    }),
    { now: NOW, workflowRuns },
  );
  assert.notEqual(second?.actionKey, 'policy-rerun');
  assert.equal(second?.actionKey, 'fix');
});

test('PM65b: CI job failures do not trigger the policy rerun lane', () => {
  const action = decidePrAction(
    pr({ checkStatus: { status: 'failed', failing: ['Test'] } }),
    { now: NOW, workflowRuns: [] },
  );
  assert.equal(action?.actionKey, 'fix');
});

function policyRefusalFixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-policy-test-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cli = path.resolve(__dirname, '../project-manager.cjs');
  const callsFile = path.join(cwd, 'calls.jsonl');
  const stateFile = path.join(cwd, 'snapshot.json');
  const planFile = path.join(cwd, 'plan.json');
  const outputFile = path.join(cwd, 'outputs.txt');
  const candidate = readyPr({
    number: 1269,
    labels: ['flow/manual-only', 'ai-review-passed', 'security-review-passed'],
    files: [{ path: 'docs/example.md' }],
    projectManagerState: { headSha: 'abc123', readySince: READY_9H },
  });
  fs.writeFileSync(
    path.join(cwd, 'gh'),
    '#!' +
      process.execPath +
      '\n' +
      [
        "const fs = require('node:fs');",
        'const args = process.argv.slice(2);',
        "fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify(args) + '\\n');",
        "const isGet = args[0] === 'api' && !args.includes('PATCH');",
        "const trackerGet = isGet && String(args[1]).includes('/issues/1305/comments');",
        "const prGet = isGet && String(args[1]).includes('/issues/1269/comments');",
        "if (isGet && process.env.TEST_FAIL_LOOKUP) { console.error('lookup failed'); process.exit(1); }",
        "if (trackerGet && process.env.TEST_FAIL_TRACKER_LOOKUP) { console.error('tracker lookup failed'); process.exit(1); }",
        "if (prGet && process.env.TEST_FAIL_LOOKUP_ONCE && !fs.existsSync(process.env.TEST_FAIL_LOOKUP_ONCE)) { fs.writeFileSync(process.env.TEST_FAIL_LOOKUP_ONCE, '1'); console.error('lookup failed once'); process.exit(1); }",
        "if (trackerGet) console.log(process.env.TEST_TRACKER_COMMENTS || '[[]]');",
        "else if (isGet) console.log(process.env.TEST_API_OBJECT ? JSON.stringify({ message: 'Not Found' }) : JSON.stringify([[{ id: 177, user: { login: 'kostua16' }, body: '<!-- project-manager-pr-state -->' }]]));",
        "if (args[0] === 'api' && args.includes('PATCH') && process.env.TEST_FAIL_PATCH) { console.error('state write failed'); process.exit(1); }",
        "if (args[0] === 'issue' && process.env.TEST_FAIL_ISSUE) { console.error('issue comment failed'); process.exit(1); }",
        "if (args[0] === 'pr' && args[1] === 'merge') { console.error(process.env.TEST_REFUSAL); process.exit(1); }",
      ].join('\n'),
    { mode: 0o755 },
  );
  function run(args, extra = {}) {
    return spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: cwd + path.delimiter + process.env.PATH,
        GH_TOKEN: '',
        GITHUB_TOKEN: '',
        GITHUB_REPOSITORY: 'kostua16/amnezia-control-panel',
        GITHUB_RUN_ID: '50252684685',
        PM_MERGE_POLICY_REVISION: '',
        TEST_CALLS: callsFile,
        ...extra,
      },
    });
  }
  function plan(prs, extra) {
    fs.writeFileSync(stateFile, JSON.stringify({ openPullRequests: prs }));
    fs.writeFileSync(outputFile, '');
    const result = run(
      [
        '--state-file',
        stateFile,
        '--route',
        'prs',
        '--alignment-mode',
        'enforce',
        '--now',
        NOW,
        '--plan-file',
        planFile,
        '--github-output',
        outputFile,
      ],
      extra,
    );
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(outputFile, 'utf8');
  }
  function apply(message, extraAction, env = {}) {
    if (extraAction) {
      const planned = JSON.parse(fs.readFileSync(planFile, 'utf8'));
      planned.actions.push(extraAction);
      fs.writeFileSync(planFile, JSON.stringify(planned));
    }
    fs.writeFileSync(callsFile, '');
    const result = run(
      [
        '--apply-plan',
        planFile,
        '--dry-run',
        'false',
        '--review-json',
        JSON.stringify({
          decision: 'merge',
          reason: 'valid review after an earlier recovered warning',
        }),
      ],
      { TEST_REFUSAL: message, ...env },
    );
    const calls = fs
      .readFileSync(callsFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(JSON.parse);
    return { ...result, calls };
  }
  return { candidate, plan, apply };
}

const exactPolicyRefusal =
  'X Pull request kostua16/amnezia-control-panel#1269 is not mergeable: the base branch policy prohibits the merge.';

// The extensionless `gh` shim resolves through its POSIX shebang; Windows
// CreateProcess cannot run it (and PATH lookup would fall back to the real
// gh), so the subprocess-backed tests are skipped on non-POSIX hosts.
const skipNonPosix = process.platform === 'win32';

test(
  'PM-policy-refusal: persist known refusal, continue the queue, skip unchanged paid review',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    assert.match(plan([candidate]), /review_pr_number=1269/);
    const result = apply(exactPolicyRefusal, {
      type: 'dispatch-workflow',
      workflow: 'pr-finalizer.yml',
      ref: 'main',
      inputs: { pr_number: '73' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(
      result.calls.some(
        (args) =>
          args.join(' ') ===
          'pr merge 1269 --squash --match-head-commit abc123',
      ),
    );
    const trackerComment = result.calls.find(
      (args) => args.slice(0, 3).join(' ') === 'issue comment 1305',
    );
    assert.ok(trackerComment);
    const trackerBody = trackerComment[trackerComment.indexOf('--body') + 1];
    assert.match(trackerBody, /deferred PR #1269:/);
    assert.match(trackerBody, /Head: `abc123`/);
    assert.ok(
      trackerBody.endsWith(
        'https://github.com/kostua16/amnezia-control-panel/actions/runs/50252684685',
      ),
    );
    assert.ok(
      result.calls.some(
        (args) => args.slice(0, 2).join(' ') === 'workflow run',
      ),
    );
    assert.ok(
      !result.calls.some((args) =>
        ['issue create', 'workflow run triage.yml'].some((prefix) =>
          args.join(' ').startsWith(prefix),
        ),
      ),
    );
    const patches = result.calls.flatMap((args) =>
      args.filter(
        (arg) =>
          arg.startsWith('body=') &&
          arg.includes('<!-- project-manager-pr-state -->'),
      ),
    );
    const refusalBody = patches.find((arg) =>
      arg.includes('- Last action: merge-policy-refused'),
    );
    const state = parseStateComment(refusalBody);
    assert.match(state.mergePolicyRefusal, /^[a-f0-9]{64}$/);
    assert.equal(state.directMergeReview, 'not-run');
    assert.ok(
      !patches.some((arg) => arg.includes('- Direct merge review: merge')),
    );

    const unchanged = {
      ...candidate,
      projectManagerState: state,
      updatedAt: '2026-07-01T10:16:00.000Z',
      comments: [{ body: 'unrelated new comment' }],
      labels: [...candidate.labels].reverse(),
    };
    assert.match(plan([unchanged]), /review_required=false/);
    assert.match(
      plan([unchanged, { ...candidate, number: 1270 }]),
      /review_pr_number=1270/,
    );
    assert.match(
      plan([{ ...unchanged, headRefOid: 'def456' }]),
      /review_pr_number=1269/,
    );
    assert.match(
      plan([{ ...unchanged, mergeStateStatus: 'CLEAN' }]),
      /review_pr_number=1269/,
    );
    assert.match(
      plan([
        {
          ...unchanged,
          reviews: [
            {
              state: 'APPROVED',
              authorAssociation: 'OWNER',
              submittedAt: NOW,
              commit: { oid: 'abc123' },
            },
          ],
        },
      ]),
      /review_pr_number=1269/,
    );
    assert.match(
      plan([unchanged], { PM_MERGE_POLICY_REVISION: '2' }),
      /review_pr_number=1269/,
    );
  },
);

test(
  'PM-policy-refusal: other terminal errors stay failures for the ordinary reporter',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    for (const error of [
      'HTTP 503',
      exactPolicyRefusal.replace('#1269', '#1270'),
    ]) {
      const result = apply(error);
      assert.notEqual(result.status, 0);
      assert.ok(
        !result.calls.some((args) =>
          args.join(' ').startsWith('issue comment'),
        ),
      );
      assert.ok(
        !result.calls
          .flat()
          .some((arg) => arg.includes('Last action: merge-policy-refused')),
      );
    }
  },
);

test('PM-policy-refusal: tracker lookup is exact on repository and PR number', () => {
  const trackers = [{ repository: 'o/r', pr: 7, issue: 70 }];
  assert.equal(findMergePolicyTracker('o/r', 7, trackers).issue, 70);
  assert.equal(findMergePolicyTracker('o/other', 7, trackers), null);
  assert.equal(findMergePolicyTracker('o/r', 8, trackers), null);
  assert.equal(findMergePolicyTracker(undefined, 7, trackers), null);
  assert.equal(findMergePolicyTracker('o/r', 7, []), null);
  assert.equal(findMergePolicyTracker('o/r', 7, null), null);
});

test('PM-policy-refusal: malformed tracker entries are ignored', () => {
  for (const entry of [
    null,
    {},
    { repository: 'o/r', pr: '7', issue: 70 },
    { repository: 'o/r', pr: 7, issue: '70' },
    { repository: 'o/r', pr: 7, issue: 0 },
    { repository: 'o/r', pr: 7 },
  ]) {
    assert.equal(findMergePolicyTracker('o/r', 7, [entry]), null);
  }
  assert.equal(findMergePolicyTracker('o/r', 7, 'not-an-array'), null);
});

test('PM-policy-refusal: policy.json lists the confirmed #1269 incident', () => {
  const policy = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../policy.json'), 'utf8'),
  );
  const trackers = policy.projectManager.mergePolicyRefusalTrackers;
  assert.ok(Array.isArray(trackers));
  assert.deepEqual(
    findMergePolicyTracker('kostua16/amnezia-control-panel', 1269, trackers),
    { repository: 'kostua16/amnezia-control-panel', pr: 1269, issue: 1305 },
  );
});

test(
  'PM-policy-refusal: refusal outside a configured tracker persists state but is still reported',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    for (const env of [
      { GITHUB_REPOSITORY: 'someone-else/amnezia-control-panel' },
      { GITHUB_REPOSITORY: '' },
    ]) {
      const result = apply(exactPolicyRefusal, undefined, env);
      assert.notEqual(result.status, 0);
      assert.ok(
        !result.calls.some((args) =>
          args.join(' ').startsWith('issue comment'),
        ),
      );
      assert.ok(
        result.calls
          .flat()
          .some((arg) => arg.includes('- Last action: merge-policy-refused')),
      );
    }
  },
);

test(
  'PM-policy-refusal: failed state write outside a tracker still reports the policy refusal',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, undefined, {
      GITHUB_REPOSITORY: 'someone-else/amnezia-control-panel',
      TEST_FAIL_PATCH: '1',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /base branch policy prohibits the merge/);
    assert.match(result.stderr, /could not persist the merge-policy refusal/);
  },
);

test(
  'PM-policy-refusal: failed tracker comment leaves the refusal unpersisted so it is retried',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, undefined, {
      TEST_FAIL_ISSUE: '1',
    });
    assert.notEqual(result.status, 0);
    assert.ok(
      result.calls.some(
        (args) => args.slice(0, 3).join(' ') === 'issue comment 1305',
      ),
    );
    assert.ok(
      !result.calls
        .flat()
        .some((arg) => arg.includes('- Last action: merge-policy-refused')),
    );
  },
);

test('PM-policy-refusal: fingerprint changes with alignment mode and merge evidence', () => {
  const pr = readyPr({
    number: 1269,
    labels: ['flow/manual-only'],
    files: [{ path: 'docs/example.md' }],
    projectManagerState: { headSha: 'abc123', readySince: READY_9H },
  });
  const base = mergePolicyFingerprint(pr, '', 'enforce');
  assert.match(base, /^[a-f0-9]{64}$/);
  assert.equal(mergePolicyFingerprint(pr, '', 'enforce'), base);
  assert.notEqual(mergePolicyFingerprint(pr, '', 'off'), base);
  assert.notEqual(mergePolicyFingerprint(pr, '2', 'enforce'), base);
});

test('PM-policy-refusal: changed merge evidence clears the stored refusal on the next patch', () => {
  const candidate = readyPr({
    number: 1269,
    labels: ['flow/manual-only', 'ai-review-passed', 'security-review-passed'],
    files: [{ path: 'docs/example.md' }],
    projectManagerState: { headSha: 'abc123', readySince: READY_9H },
  });
  const options = { now: NOW, alignmentMode: 'off', mergePolicyRevision: '' };
  const refused = {
    ...candidate,
    projectManagerState: {
      ...candidate.projectManagerState,
      mergePolicyRefusal: mergePolicyFingerprint(candidate, '', 'off'),
    },
  };
  const decision = decidePrAction(
    { ...refused, mergeStateStatus: 'CLEAN' },
    options,
  );
  assert.equal(decision?.type, 'direct-merge-review-required');
  assert.equal(decision.statePatch.state.lastAction, 'direct-merge');
  assert.equal(decision.statePatch.state.mergePolicyRefusal, '');
});

test(
  'PM-policy-refusal: deferral skips only the merge-success patch, later state writes apply',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, {
      type: 'upsert-pr-state',
      number: 1269,
      state: { lastAction: 'duplicate-flag', duplicateFlaggedAt: NOW },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(
      !result.calls
        .flat()
        .some((arg) => arg.includes('- Last action: direct-merge')),
    );
    assert.ok(
      result.calls
        .flat()
        .some((arg) => arg.includes('- Last action: duplicate-flag')),
    );
  },
);

test(
  'PM-policy-refusal: malformed comment lookup skips the state upsert without crashing',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, undefined, {
      TEST_API_OBJECT: '1',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(
      result.calls.some(
        (args) => args.slice(0, 3).join(' ') === 'issue comment 1305',
      ),
    );
    assert.ok(
      !result.calls
        .flat()
        .some((arg) => arg.includes('<!-- project-manager-pr-state -->')),
    );
  },
);

test(
  'PM-policy-refusal: later merge-flow state patches never overwrite the persisted refusal',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, {
      type: 'upsert-pr-state',
      number: 1269,
      state: { lastAction: 'alignment-review' },
    });
    assert.equal(result.status, 0, result.stderr);
    const writes = result.calls
      .flat()
      .filter(
        (arg) =>
          arg.startsWith('body=') &&
          arg.includes('<!-- project-manager-pr-state -->'),
      );
    assert.ok(writes.length > 0);
    assert.ok(
      writes.every((arg) => arg.includes('- Merge policy refusal: ')),
      'every state write after the refusal keeps the fingerprint',
    );
    assert.ok(
      !writes.some((arg) => arg.includes('- Last action: alignment-review')),
    );
    assert.ok(
      writes[writes.length - 1].includes('- Last action: merge-policy-refused'),
    );
  },
);

test(
  'PM-policy-refusal: a failed comment lookup skips the state upsert instead of duplicating it',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, undefined, {
      TEST_FAIL_LOOKUP: '1',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.calls.some((args) => args.includes('PATCH')));
    assert.ok(
      !result.calls
        .flat()
        .some((arg) => arg.includes('<!-- project-manager-pr-state -->')),
    );
  },
);

test('PM-policy-refusal: only trusted authors may carry project-manager state', () => {
  const trusted = ['kostua16', 'github-actions'];
  const mine = { user: { login: 'kostua16' } };
  const bot = { user: { login: 'github-actions[bot]' } };
  const cliBot = { author: { login: 'github-actions' } };
  const stranger = { user: { login: 'attacker' } };
  assert.equal(isTrustedStateComment(mine, trusted), true);
  assert.equal(isTrustedStateComment(bot, trusted), true);
  assert.equal(isTrustedStateComment(cliBot, trusted), true);
  assert.equal(isTrustedStateComment(stranger, trusted), false);
  assert.equal(isTrustedStateComment({}, trusted), false);
  // An empty or missing list fails closed instead of trusting everyone.
  assert.equal(isTrustedStateComment(mine, []), false);
  assert.equal(isTrustedStateComment(stranger, []), false);
});

test('PM-policy-refusal: a newer forged state comment is ignored', () => {
  const body = (head, extra = '') =>
    ['<!-- project-manager-pr-state -->', `- Head SHA: ${head}`, extra]
      .filter(Boolean)
      .join('\n');
  const real = {
    user: { login: 'kostua16' },
    createdAt: '2026-12-18T10:00:00Z',
    body: body('real-head'),
  };
  const forged = {
    user: { login: 'attacker' },
    createdAt: '2026-12-18T11:00:00Z',
    body: body('forged-head', '- Merge policy refusal: ' + 'a'.repeat(64)),
  };
  const state = latestProjectManagerState([real, forged]);
  assert.equal(state.headSha, 'real-head');
  assert.equal(state.mergePolicyRefusal, '');
});

test('PM-policy-refusal: production policy pins the trusted state authors', () => {
  const policy = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../policy.json'), 'utf8'),
  );
  const authors = policy.projectManager.trustedStateAuthors;
  assert.ok(Array.isArray(authors) && authors.length > 0);
  assert.ok(authors.includes('kostua16'));
  assert.ok(authors.includes('github-actions'));
  // The module default (no explicit list argument) is built from that policy.
  assert.equal(isTrustedStateComment({ user: { login: 'kostua16' } }), true);
  assert.equal(
    isTrustedStateComment({ user: { login: 'github-actions[bot]' } }),
    true,
  );
  assert.equal(isTrustedStateComment({ user: { login: 'attacker' } }), false);
  assert.equal(isTrustedStateComment({}), false);
});

test('PM-policy-refusal: unusable trustedStateAuthors falls back to workflow bot and repo owner', () => {
  const scriptsDir = path.resolve(__dirname, '..');
  const probe = (policyAuthors, repository) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-authors-'));
    try {
      fs.cpSync(scriptsDir, path.join(root, 'scripts'), {
        recursive: true,
        filter: (src) => path.basename(src) !== '__tests__',
      });
      const projectManager = {};
      if (policyAuthors !== undefined) {
        projectManager.trustedStateAuthors = policyAuthors;
      }
      fs.writeFileSync(
        path.join(root, 'policy.json'),
        JSON.stringify({ projectManager }),
      );
      const code = `
        const m = require(${JSON.stringify(path.join(root, 'scripts', 'project-manager.cjs'))});
        const ok = (login) => m.isTrustedStateComment({ user: { login } });
        process.stdout.write(JSON.stringify({
          owner: ok('kostua16'),
          bot: ok('github-actions[bot]'),
          stranger: ok('attacker'),
        }));
      `;
      const result = spawnSync(process.execPath, ['-e', code], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_REPOSITORY: repository },
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  const fallback = { owner: true, bot: true, stranger: false };
  assert.deepEqual(probe(undefined, 'kostua16/repo'), fallback);
  assert.deepEqual(probe([], 'kostua16/repo'), fallback);
  assert.deepEqual(probe('kostua16', 'kostua16/repo'), fallback);
  assert.deepEqual(probe(['[bot]', '   ', 7], 'kostua16/repo'), fallback);
  // Padded entries are trimmed and matched.
  assert.deepEqual(probe([' KosTua16 '], 'other/repo'), {
    owner: true,
    bot: false,
    stranger: false,
  });
  // Unset repository: only the workflow bot is trusted, never everyone.
  assert.deepEqual(probe([], ''), { owner: false, bot: true, stranger: false });
});

const MERGE_READY_LABELS = [
  'ai-review-passed',
  'security-review-passed',
  'flow/finalizer-dispatched',
];

test('PM-merge-pin: every merge-capable action carries the evaluated head', () => {
  // Stalled workflow-issue path: pre-review and live-verdict shapes.
  const stalled = (extra) =>
    decidePrAction(
      readyPr({
        labels: MERGE_READY_LABELS,
        projectManagerState: { headSha: 'abc123', readySince: READY_2H },
        ...extra,
      }),
      { now: NOW },
    );
  const review = stalled().actions.find(
    (action) => action.type === 'direct-merge-review-required',
  );
  assert.equal(review.headSha, 'abc123');
  const merge = stalled({
    projectManagerReview: { decision: 'merge', reason: 'safe' },
  }).actions.find((action) => action.type === 'merge-pr');
  assert.equal(merge.headSha, 'abc123');

  // Manual-only path: review required and merge.
  const manualLabels = [
    'ai-review-passed',
    'security-review-passed',
    'flow/manual-only',
    'maintainer-approved',
  ];
  const manual = (extra) =>
    decidePrAction(
      readyPr({
        labels: manualLabels,
        projectManagerState: { headSha: 'abc123', readySince: READY_2H },
        ...extra,
      }),
      { now: NOW },
    );
  assert.equal(manual().headSha, 'abc123');
  assert.equal(
    manual({
      projectManagerReview: { decision: 'merge', reason: 'approved' },
    }).actions.find((action) => action.type === 'merge-pr').headSha,
    'abc123',
  );

  // Alignment path: review required and merge after the live verdict.
  const alignment = decidePrAction(alignmentPr(), ENFORCE);
  assert.equal(alignment.headSha, 'abc123');
  const alignmentMerge = alignmentActionsForDecision(alignment.alignmentCtx, {
    decision: 'merge',
    reason: 'aligned',
  }).actions.find((action) => action.type === 'merge-pr');
  assert.equal(alignmentMerge.headSha, 'abc123');
});

const pmCli = path.resolve(__dirname, '../project-manager.cjs');

function dryRunApply(t, actions, review, { expectFailure = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-pin-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const planFile = path.join(dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({ actions }));
  const result = spawnSync(
    process.execPath,
    [
      pmCli,
      '--apply-plan',
      planFile,
      '--dry-run',
      'true',
      '--review-json',
      JSON.stringify(review),
    ],
    { encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '' } },
  );
  if (expectFailure) return result;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('PM-merge-pin: apply pins the merge to the head carried by the action', (t) => {
  const merge = { decision: 'merge', reason: 'safe' };
  // A merge action without the evaluated head is refused, never run unpinned.
  const unpinned = dryRunApply(t, [{ type: 'merge-pr', number: 42 }], merge, {
    expectFailure: true,
  });
  assert.notEqual(unpinned.status, 0);
  assert.match(unpinned.stderr, /without the evaluated head SHA/);
  assert.doesNotMatch(unpinned.stdout, /gh pr merge/);
  for (const type of ['merge-pr', 'review-approved-merge']) {
    assert.match(
      dryRunApply(t, [{ type, number: 42, headSha: 'abc123' }], merge),
      /\[dry-run\] gh pr merge 42 --squash --match-head-commit abc123\r?\n/,
    );
  }
  assert.match(
    dryRunApply(
      t,
      [{ type: 'direct-merge-review-required', number: 42, headSha: 'abc123' }],
      merge,
    ),
    /\[dry-run\] gh pr merge 42 --squash --match-head-commit abc123\r?\n/,
  );
  // The manual-only refusal context keeps winning over the action head.
  assert.match(
    dryRunApply(
      t,
      [
        {
          type: 'merge-pr',
          number: 42,
          headSha: 'old111',
          mergePolicyContext: { headSha: 'abc123' },
        },
      ],
      merge,
    ),
    /--match-head-commit abc123\r?\n/,
  );
});

test('PM-merge-pin: a live merge verdict on a stalled non-manual PR merges pinned end to end', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-pin-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'snapshot.json');
  const planFile = path.join(dir, 'plan.json');
  const outputFile = path.join(dir, 'outputs.txt');
  fs.writeFileSync(outputFile, '');
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      openPullRequests: [
        readyPr({
          labels: MERGE_READY_LABELS,
          projectManagerState: { headSha: 'abc123', readySince: READY_2H },
        }),
      ],
    }),
  );
  const env = { ...process.env, GITHUB_REPOSITORY: '' };
  const planned = spawnSync(
    process.execPath,
    [
      pmCli,
      '--state-file',
      stateFile,
      '--route',
      'prs',
      '--now',
      NOW,
      '--plan-file',
      planFile,
      '--github-output',
      outputFile,
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  assert.ok(
    plan.actions.some(
      (action) =>
        action.type === 'direct-merge-review-required' &&
        action.headSha === 'abc123',
    ),
  );
  const applied = spawnSync(
    process.execPath,
    [
      pmCli,
      '--apply-plan',
      planFile,
      '--dry-run',
      'true',
      '--review-json',
      JSON.stringify({ decision: 'merge', reason: 'safe' }),
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(
    applied.stdout,
    /\[dry-run\] gh pr merge 42 --squash --match-head-commit abc123\r?\n/,
  );
});

test(
  'PM-merge-pin: a head that moved before the merge is skipped, not reported or recorded as a refusal',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(
      'GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)',
      {
        type: 'dispatch-workflow',
        workflow: 'pr-finalizer.yml',
        ref: 'main',
        inputs: { pr_number: '73' },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /head moved before merge/);
    assert.ok(
      result.calls.some(
        (args) =>
          args.join(' ') ===
          'pr merge 1269 --squash --match-head-commit abc123',
      ),
    );
    // The queue continues past the skipped merge.
    assert.ok(
      result.calls.some(
        (args) => args.slice(0, 2).join(' ') === 'workflow run',
      ),
    );
    assert.ok(
      !result.calls.some((args) => args.join(' ').startsWith('issue comment')),
    );
    assert.ok(
      !result.calls
        .flat()
        .some((arg) => arg.includes('Last action: merge-policy-refused')),
    );
    // No merge happened, so no merge-flow state may claim one.
    assert.ok(
      !result.calls
        .flat()
        .some((arg) => arg.includes('- Last action: direct-merge')),
    );
  },
);

const trackerMarker = '<!-- pm-merge-policy-refusal pr=1269 head=abc123 -->';
const trackerRunUrl =
  'https://github.com/kostua16/amnezia-control-panel/actions/runs/50252684685';

function trackerComments(...comments) {
  return JSON.stringify([
    comments.map((comment) => ({
      user: { login: 'kostua16' },
      created_at: '2026-07-01T09:00:00Z',
      ...comment,
    })),
  ]);
}

function trackerCalls(calls) {
  return {
    posts: calls.filter(
      (args) => args.slice(0, 3).join(' ') === 'issue comment 1305',
    ),
    patches: calls.filter(
      (args) =>
        args.includes('PATCH') &&
        args.some((arg) => arg.includes('/issues/comments/9001')),
    ),
  };
}

function assertRefusalPersisted(calls, expected) {
  assert.equal(
    calls
      .flat()
      .some((arg) => arg.includes('- Last action: merge-policy-refused')),
    expected,
  );
}

test(
  'PM-tracker-comment: a new refusal posts one comment led by the PR+head marker',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const first = apply(exactPolicyRefusal);
    assert.equal(first.status, 0, first.stderr);
    assertRefusalPersisted(first.calls, true);
    const { posts, patches } = trackerCalls(first.calls);
    assert.equal(patches.length, 0);
    assert.equal(posts.length, 1);
    const body = posts[0][posts[0].indexOf('--body') + 1];
    assert.equal(body.split('\n')[0], trackerMarker);
    assert.match(body, /deferred PR #1269:/);
    assert.ok(body.endsWith(trackerRunUrl));
  },
);

test(
  'PM-tracker-comment: the same PR+head refreshes the existing comment in place',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, undefined, {
      TEST_TRACKER_COMMENTS: trackerComments({
        id: 9001,
        body: `${trackerMarker}\nProject Manager deferred PR #1269: older run`,
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    const { posts, patches } = trackerCalls(result.calls);
    assert.equal(posts.length, 0);
    assert.equal(patches.length, 1);
    const body = patches[0].find((arg) => arg.startsWith('body='));
    assert.ok(body.startsWith(`body=${trackerMarker}\n`));
    assert.ok(body.endsWith(trackerRunUrl));
    assertRefusalPersisted(result.calls, true);
  },
);

test(
  'PM-tracker-comment: finds an older marker comment behind newer unrelated comments on a later page',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const base = { user: { login: 'kostua16' } };
    const result = apply(exactPolicyRefusal, undefined, {
      TEST_TRACKER_COMMENTS: JSON.stringify([
        [
          {
            ...base,
            id: 9001,
            created_at: '2026-07-01T09:00:00Z',
            body: `${trackerMarker}\nProject Manager deferred PR #1269: older run`,
          },
        ],
        [
          {
            ...base,
            id: 9002,
            created_at: '2026-07-02T09:00:00Z',
            body: 'unrelated newer comment',
          },
          {
            ...base,
            id: 9003,
            created_at: '2026-07-03T09:00:00Z',
            body: 'another unrelated newer comment',
          },
        ],
      ]),
    });
    assert.equal(result.status, 0, result.stderr);
    const { posts, patches } = trackerCalls(result.calls);
    assert.equal(posts.length, 0);
    assert.equal(patches.length, 1);
    assert.ok(patches[0].some((arg) => arg.includes('comments/9001')));
  },
);

test(
  'PM-tracker-comment: a malformed comment entry counts as a failed lookup, not as no comment',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, undefined, {
      TEST_TRACKER_COMMENTS: JSON.stringify([[null]]),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /lookup for #\d+ failed/);
    const { posts, patches } = trackerCalls(result.calls);
    assert.equal(patches.length, 0);
    assert.equal(posts.length, 1);
    assertRefusalPersisted(result.calls, true);
  },
);

test(
  'PM-tracker-comment: forged, quoted, other-PR and other-head markers never match',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const body = `${trackerMarker}\nProject Manager deferred PR #1269`;
    const cases = {
      'untrusted author': { id: 9001, user: { login: 'attacker' }, body },
      'marker quoted below the first line': {
        id: 9001,
        body: `> quoting a report\n${body}`,
      },
      'another PR on the same issue': {
        id: 9001,
        body: body.replace('pr=1269', 'pr=1270'),
      },
      'an earlier head of the same PR': {
        id: 9001,
        body: body.replace('head=abc123', 'head=old000'),
      },
    };
    for (const [name, comment] of Object.entries(cases)) {
      const result = apply(exactPolicyRefusal, undefined, {
        TEST_TRACKER_COMMENTS: trackerComments(comment),
      });
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      const { posts, patches } = trackerCalls(result.calls);
      assert.equal(patches.length, 0, name);
      assert.equal(posts.length, 1, name);
    }
  },
);

test(
  'PM-tracker-comment: a failed tracker lookup posts a new comment rather than losing the notice',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, undefined, {
      TEST_FAIL_TRACKER_LOOKUP: '1',
    });
    assert.equal(result.status, 0, result.stderr);
    const { posts, patches } = trackerCalls(result.calls);
    assert.equal(patches.length, 0);
    assert.equal(posts.length, 1);
    assertRefusalPersisted(result.calls, true);
  },
);

test(
  'PM-tracker-comment: a failed refresh propagates and leaves the refusal unpersisted for retry',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const result = apply(exactPolicyRefusal, undefined, {
      TEST_FAIL_PATCH: '1',
      TEST_TRACKER_COMMENTS: trackerComments({
        id: 9001,
        body: `${trackerMarker}\nProject Manager deferred PR #1269: older run`,
      }),
    });
    assert.notEqual(result.status, 0);
    const { posts, patches } = trackerCalls(result.calls);
    assert.equal(patches.length, 1);
    assert.equal(posts.length, 0);
    assertRefusalPersisted(result.calls, false);
  },
);

test(
  'PM-policy-refusal: a one-shot lookup failure skips the refusal write but later writes still carry the fingerprint',
  { skip: skipNonPosix },
  (t) => {
    const { candidate, plan, apply } = policyRefusalFixture(t);
    plan([candidate]);
    const onceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-once-'));
    t.after(() => fs.rmSync(onceDir, { recursive: true, force: true }));
    const result = apply(
      exactPolicyRefusal,
      {
        type: 'upsert-pr-state',
        number: 1269,
        state: { lastAction: 'duplicate-flag', duplicateFlaggedAt: NOW },
      },
      { TEST_FAIL_LOOKUP_ONCE: path.join(onceDir, 'failed-once') },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stderr,
      /skipping state upsert for PR #1269; comment lookup returned no pages/,
    );
    assert.ok(
      result.calls.some(
        (args) => args.slice(0, 3).join(' ') === 'issue comment 1305',
      ),
    );
    const writes = result.calls
      .flat()
      .filter(
        (arg) =>
          arg.startsWith('body=') &&
          arg.includes('<!-- project-manager-pr-state -->'),
      );
    // The refusal write was skipped, and the deferral still suppresses the
    // merge-success patch that would otherwise persist `merge` for this head.
    assert.ok(
      !writes.some((arg) =>
        arg.includes('- Last action: merge-policy-refused'),
      ),
    );
    assert.ok(
      !writes.some((arg) => arg.includes('- Last action: direct-merge')),
    );
    assert.ok(
      !writes.some((arg) => arg.includes('- Direct merge review: merge')),
    );
    // A later unrelated write (lookup succeeds again) carries the fingerprint.
    assert.equal(writes.length, 1);
    assert.match(writes[0], /- Last action: duplicate-flag/);
    assert.match(writes[0], /- Merge policy refusal: [a-f0-9]{64}/);
  },
);
