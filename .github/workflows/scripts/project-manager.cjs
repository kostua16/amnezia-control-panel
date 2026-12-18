#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */

const { execFileSync } = require('child_process');
const { createHash } = require('node:crypto');
const fs = require('fs');
const path = require('path');
const { isTrackingIssue } = require('./lib/tracking-issue.cjs');
const {
  getRequiredCheckStatus: requiredCheckStatusOf,
} = require('./required-check-evidence.cjs');

const STATE_MARKER = '<!-- project-manager-pr-state -->';
const ISSUE_MARKER = '<!-- project-manager-workflow-issue -->';
const CLAUDE_ESCALATION_MARKER = '<!-- project-manager-claude-escalation -->';
const REBASE_SUMMARY_MARKER = '<!-- rebase-pr-summary -->';
const FIX_REVIEW_SUMMARY_MARKER = '<!-- fix-review-summary -->';
const DEFAULT_NOW = '2026-01-01T00:00:00.000Z';
const CANCELLED_ESCALATION_THRESHOLD = 2;
const ACTIVE_RUN_STATUSES = new Set([
  'queued',
  'in_progress',
  'pending',
  'waiting',
  'requested',
]);
const FAILURE_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'action_required',
  'startup_failure',
]);

const ALIGNMENT_ESCALATION_MARKER =
  '<!-- project-manager-alignment-escalation -->';
const ALIGNMENT_VETO_MARKER = '<!-- project-manager-alignment-veto -->';
const ALIGNMENT_FINDINGS_MARKER = '<!-- project-manager-alignment-findings -->';

const WORKFLOW_POLICY = (() => {
  try {
    return JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '..', 'policy.json'), 'utf8'),
    );
  } catch {
    return {};
  }
})();
const PM_ALIGNMENT_POLICY = WORKFLOW_POLICY.projectManager ?? {};
const ALIGNMENT_MENTION = PM_ALIGNMENT_POLICY.alignmentMention ?? '@kostua16';
const ALIGNMENT_VETO_WINDOW_HOURS = Number(
  PM_ALIGNMENT_POLICY.alignmentVetoWindowHours ?? 4,
);
const MAX_ALIGNMENT_FIX_ROUNDS = Number(
  PM_ALIGNMENT_POLICY.maxAlignmentFixRounds ?? 3,
);
const MAX_FIX_REVIEW_ROUNDS = Number(
  PM_ALIGNMENT_POLICY.maxFixReviewRounds ?? 3,
);
// Only comments from these logins may carry project-manager state. "[bot]"
// suffixes and case are ignored because REST and gh pr view spell the same bot
// differently. The list fails closed: when policy.json is missing, unparseable
// or lists nothing, fall back to the workflow bot and the repository owner
// instead of trusting every commenter.
const normalizeLogin = (login) =>
  (typeof login === 'string' ? login : '')
    .trim()
    .replace(/\[bot\]$/i, '')
    .toLowerCase();
// Normalize before deciding whether the policy list is usable, so entries
// such as "[bot]" cannot leave an empty list without the fallback.
const configuredStateAuthors = (
  Array.isArray(PM_ALIGNMENT_POLICY.trustedStateAuthors)
    ? PM_ALIGNMENT_POLICY.trustedStateAuthors
    : []
)
  .map(normalizeLogin)
  .filter(Boolean);
const TRUSTED_STATE_AUTHORS =
  configuredStateAuthors.length > 0
    ? configuredStateAuthors
    : [
        'github-actions',
        String(process.env.GITHUB_REPOSITORY ?? '').split('/')[0],
      ]
        .map(normalizeLogin)
        .filter(Boolean);
const MERGE_POLICY_REFUSAL_TRACKERS =
  PM_ALIGNMENT_POLICY.mergePolicyRefusalTrackers ?? [];
const PROTECTED_MERGE_AUTHORITY_PATHS =
  PM_ALIGNMENT_POLICY.protectedMergeAuthorityPaths ?? [
    '.github/workflows/project-manager.yml',
    '.github/workflows/scripts/project-manager.cjs',
    '.github/workflows/scripts/evaluate-pr-policy.cjs',
    '.github/workflows/scripts/evaluate-pr-finalizer-decision.cjs',
    '.github/workflows/scripts/orchestrate-pr-flow.cjs',
    '.github/workflows/policy.json',
    '.github/pr-flow.json',
    '.claude/agents/kos-project-manager.md',
    '.claude/skills/kos-project-manager-',
  ];

const REPAIR_WORKFLOWS = [
  { workflow: 'fix-pr.yml', key: 'fixPr' },
  { workflow: 'fix-issue.yml', key: 'fixIssue' },
  { workflow: 'fix-review.yml', key: 'fixReview', summary: 'fixReview' },
  { workflow: 'rebase-pr.yml', key: 'rebasePr', summary: 'rebase' },
  { workflow: '_auto-fix-ci.yml', key: 'autoFixCi' },
  { workflow: 'pr-finalizer.yml', key: 'finalizer' },
];

const WORKFLOW_RUN_COLLECTION_WORKFLOWS = [
  'project-manager.yml',
  'fix-pr.yml',
  'fix-issue.yml',
  'fix-review.yml',
  'rebase-pr.yml',
  '_auto-fix-ci.yml',
  'pr-finalizer.yml',
];

const WORKFLOW_NAME_ALIASES = new Map([
  ['ci', 'ci.yml'],
  ['project manager', 'project-manager.yml'],
  ['fix pr', 'fix-pr.yml'],
  ['fix issue', 'fix-issue.yml'],
  ['fix review', 'fix-review.yml'],
  ['rebase pr', 'rebase-pr.yml'],
  ['auto fix ci', '_auto-fix-ci.yml'],
  ['auto-fix ci', '_auto-fix-ci.yml'],
  ['pr finalizer', 'pr-finalizer.yml'],
]);

const PR_PRODUCER_REGISTRY = [
  {
    workflow: 'audit-auto-prs.yml',
    category: 'proactive',
    dispatchRef: 'main',
    inputs: {},
    cooldownHours: 6,
    dedupe: { titlePrefix: 'ci(workflows): audit automation-created PRs' },
  },
  {
    workflow: 'audit-fix.yml',
    category: 'proactive',
    dispatchRef: 'main',
    inputs: { lane: 'auto' },
    cooldownHours: 12,
    dedupe: { titlePrefix: 'fix(audit):' },
  },
  {
    workflow: 'docs-drift.yml',
    category: 'proactive',
    dispatchRef: 'main',
    inputs: {},
    cooldownHours: 24,
    dedupe: { titlePrefix: 'docs: reconcile documentation drift' },
  },
  {
    workflow: 'gsd-planning-execute.yml',
    category: 'proactive',
    dispatchRef: 'main',
    inputs: { dry_run: 'false', max_plans: '1' },
    cooldownHours: 6,
    dedupe: { titlePrefix: 'feat(gsd): execute planning intake' },
  },
  {
    workflow: 'monitor-amnezia-control-panel-github-runs.yml',
    category: 'proactive',
    dispatchRef: 'main',
    inputs: {},
    cooldownHours: 4,
    dedupe: { titlePrefix: 'fix(ci): monitored GitHub run finding - ' },
  },
  {
    workflow: 'maintenance.yml',
    category: 'proactive',
    dispatchRef: 'main',
    inputs: {},
    cooldownHours: 12,
    dedupe: { titlePrefix: 'chore: persist daily maintenance changes' },
  },
  {
    workflow: 'suggest-improvements.yml',
    category: 'proactive',
    dispatchRef: 'main',
    inputs: {},
    cooldownHours: 24,
    dedupe: { titlePrefix: 'planning: repo-wide improvement follow-ups' },
  },
  {
    workflow: 'workflow-health-optimize.yml',
    category: 'proactive',
    dispatchRef: 'main',
    inputs: {},
    cooldownHours: 4,
    dedupe: { titlePrefix: 'ci(workflows): hourly optimization - ' },
  },
  {
    workflow: 'gsd-planning.yml',
    category: 'conditional-proactive',
    dispatchRef: 'main',
    inputsFrom: 'phase_candidate',
    cooldownHours: 24,
    dedupe: { titlePrefix: 'planning: refresh GSD phase ' },
  },
  {
    workflow: 'fix-issue.yml',
    category: 'contextual',
    reason: 'Requires a standalone issue /fix trigger.',
  },
  {
    workflow: 'fix-pr.yml',
    category: 'contextual',
    reason: 'Requires a failed PR check or trusted PR /fix trigger.',
  },
  {
    workflow: 'fix-branch.yml',
    category: 'contextual',
    reason: 'Requires failed CI on main/develop without an associated PR.',
  },
  {
    workflow: '_auto-fix-ci.yml',
    category: 'contextual',
    reason: 'Reusable workflow called by fix-pr/fix-branch only.',
  },
  {
    workflow: 'fix-review.yml',
    category: 'contextual',
    reason: 'Requires PR review blockers or trusted /fix-review.',
  },
  {
    workflow: 'rebase-pr.yml',
    category: 'contextual',
    reason: 'Requires merge conflict, stale Code Review, or trusted /rebase.',
  },
  {
    workflow: 'pr-finalizer.yml',
    category: 'contextual',
    reason: 'Requires a ready PR.',
  },
  {
    workflow: 'pr-improve.yml',
    category: 'contextual',
    reason: 'PR-flow dispatches it for a specific PR/head.',
  },
];

const INTENTIONAL_PR_PRODUCER_EXCLUSIONS = [
  {
    workflow: 'audit-fix.yml',
    reason: 'Covered as proactive only for lane=auto.',
  },
];

function getArg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

function toBoolean(value) {
  return String(value ?? '').toLowerCase() === 'true';
}

function toNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readJson(filePath, fallback = null) {
  if (!filePath) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function unique(values) {
  return [...new Set((values ?? []).filter(Boolean))];
}

function normalizeLabels(labels) {
  return unique(
    (labels ?? []).map((label) => {
      if (typeof label === 'string') return label;
      return label.name;
    }),
  );
}

function labelObjects(labels) {
  return (labels ?? []).map((label) =>
    typeof label === 'string' ? { name: label } : label,
  );
}

function hasLabel(pr, name) {
  return normalizeLabels(pr.labels).includes(name);
}

function authorAssociation(value) {
  return (
    value?.author_association ??
    value?.authorAssociation ??
    value?.author?.association ??
    ''
  );
}

function parseDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function hoursBetween(start, end) {
  const left = parseDate(start);
  const right = parseDate(end);
  if (!left || !right) return 0;
  return (right.getTime() - left.getTime()) / (60 * 60 * 1000);
}

function isOlderThan(value, now, hours) {
  return hoursBetween(value, now) >= hours;
}

function sortNewest(items) {
  return [...(items ?? [])].sort((a, b) =>
    String(
      b.updatedAt ?? b.updated_at ?? b.createdAt ?? b.created_at ?? '',
    ).localeCompare(
      String(a.updatedAt ?? a.updated_at ?? a.createdAt ?? a.created_at ?? ''),
    ),
  );
}

function normalizeState(pr) {
  const raw = pr.projectManagerState ?? pr.managerState ?? {};
  const headSha = pr.headRefOid ?? pr.headSha ?? '';
  if (raw.headSha && raw.headSha !== headSha) {
    return {
      headSha,
      readySince: '',
      lastAction: '',
      lastActionAt: '',
      directMergeReview: 'not-run',
      directMergeReviewAt: '',
      cooldowns: {},
      workflowIssueNumber: raw.workflowIssueNumber,
      workflowIssueUrl: raw.workflowIssueUrl,
      blockedSince: '',
      blockedEscalatedAt: '',
      depsReviewRedispatchedAt: '',
      duplicateFlaggedAt: '',
      ciRerunAt: '',
      policyRerunAt: '',
      // Fix rounds are counted per PR, not per head: each alignment-driven
      // fix pushes a new head, so a per-head counter would never reach the cap.
      alignmentFixRounds: toNumber(
        raw.alignmentFixRounds ?? raw.alignment_fix_rounds,
        0,
      ),
      alignmentVetoExpiresAt: '',
      alignmentEscalatedAt: '',
      // Per head: a successful fix-review pushes a new head, so surviving
      // rounds on the same head mean the loop is not making progress.
      fixReviewRounds: 0,
      fixReviewEscalatedAt: '',
      // Per PR: draft age is measured from createdAt, which a new head does
      // not change — resetting would re-escalate after every refresh.
      draftEscalatedAt: raw.draftEscalatedAt ?? raw.draft_escalated_at ?? '',
    };
  }

  return {
    headSha,
    mergePolicyRefusal: raw.mergePolicyRefusal ?? '',
    readySince: raw.readySince ?? raw.ready_since ?? '',
    lastAction: raw.lastAction ?? raw.last_action ?? '',
    lastActionAt: raw.lastActionAt ?? raw.last_action_at ?? '',
    directMergeReview:
      raw.directMergeReview ?? raw.direct_merge_review ?? 'not-run',
    directMergeReviewAt:
      raw.directMergeReviewAt ?? raw.direct_merge_review_at ?? '',
    cooldowns: raw.cooldowns ?? {},
    workflowIssueNumber: raw.workflowIssueNumber ?? raw.workflow_issue_number,
    workflowIssueUrl: raw.workflowIssueUrl ?? raw.workflow_issue_url,
    blockedSince: raw.blockedSince ?? raw.blocked_since ?? '',
    blockedEscalatedAt:
      raw.blockedEscalatedAt ?? raw.blocked_escalated_at ?? '',
    depsReviewRedispatchedAt:
      raw.depsReviewRedispatchedAt ?? raw.deps_review_redispatched_at ?? '',
    duplicateFlaggedAt:
      raw.duplicateFlaggedAt ?? raw.duplicate_flagged_at ?? '',
    ciRerunAt: raw.ciRerunAt ?? raw.ci_rerun_at ?? '',
    policyRerunAt: raw.policyRerunAt ?? raw.policy_rerun_at ?? '',
    alignmentFixRounds: toNumber(
      raw.alignmentFixRounds ?? raw.alignment_fix_rounds,
      0,
    ),
    alignmentVetoExpiresAt:
      raw.alignmentVetoExpiresAt ?? raw.alignment_veto_expires_at ?? '',
    alignmentEscalatedAt:
      raw.alignmentEscalatedAt ?? raw.alignment_escalated_at ?? '',
    fixReviewRounds: toNumber(raw.fixReviewRounds ?? raw.fix_review_rounds, 0),
    fixReviewEscalatedAt:
      raw.fixReviewEscalatedAt ?? raw.fix_review_escalated_at ?? '',
    draftEscalatedAt: raw.draftEscalatedAt ?? raw.draft_escalated_at ?? '',
  };
}

function cooldownActive(state, key, now, hours = 1) {
  const at = state.cooldowns?.[key];
  return Boolean(at && hoursBetween(at, now) < hours);
}

function checkStatus(pr) {
  const status = pr.checkStatus ?? pr.requiredCheckStatus ?? {};
  const normalized =
    typeof status === 'string'
      ? { status }
      : { status: status.status ?? 'unknown', ...status };
  if (normalized.status && normalized.status !== 'unknown') return normalized;

  const labelStatus = deriveCheckStatusFromLabels(pr.labels);
  return labelStatus.status !== 'unknown' ? labelStatus : normalized;
}

function statusCheckItems(rollup) {
  if (Array.isArray(rollup)) return rollup;
  if (Array.isArray(rollup?.nodes)) return rollup.nodes;
  if (Array.isArray(rollup?.contexts)) return rollup.contexts;
  return [];
}

function deriveCheckStatusFromRollup(rollup) {
  // pr-flow/* contexts are the orchestrator's own visibility statuses, not CI
  // checks. The aggregate pr-flow/ready stays "pending" while the orchestrator
  // waits or loops, so counting it here deadlocks project-manager against
  // pr-flow (each waits for the other to report done).
  const items = statusCheckItems(rollup).filter(
    (item) => !String(item.context ?? item.name ?? '').startsWith('pr-flow/'),
  );
  if (items.length === 0) return { status: 'unknown' };

  const normalized = items.map((item) => {
    const state = String(item.state ?? item.status ?? '').toUpperCase();
    const conclusion = String(item.conclusion ?? '').toUpperCase();
    return {
      name:
        item.name ??
        item.context ??
        item.workflowName ??
        item.checkSuite?.workflowRun?.workflow?.name ??
        '',
      state,
      conclusion,
    };
  });

  const failed = normalized.filter(
    (item) =>
      ['FAILURE', 'ERROR'].includes(item.state) ||
      ['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'CANCELLED'].includes(
        item.conclusion,
      ),
  );
  if (failed.length > 0) {
    return {
      status: 'failed',
      failed: failed.map((item) => item.name).filter(Boolean),
    };
  }

  const pending = normalized.some(
    (item) =>
      ['PENDING', 'QUEUED', 'IN_PROGRESS', 'REQUESTED', 'WAITING'].includes(
        item.state,
      ) ||
      (item.state && item.state !== 'SUCCESS' && item.state !== 'COMPLETED') ||
      (item.conclusion === '' && item.state !== 'SUCCESS'),
  );
  if (pending) return { status: 'pending' };

  return { status: 'passed' };
}

function deriveCheckStatusFromLabels(labels) {
  const names = normalizeLabels(labels);
  if (names.includes('flow/checks-failed')) {
    return {
      status: 'failed',
      source: 'flow-label',
      failed: ['flow/checks-failed'],
    };
  }
  if (names.includes('flow/checks-pending')) {
    return { status: 'pending', source: 'flow-label' };
  }
  return { status: 'unknown' };
}

function checksPassed(pr) {
  return checkStatus(pr).status === 'passed';
}

function checksFailed(pr) {
  return checkStatus(pr).status === 'failed';
}

function reviewSignalsPassed(pr) {
  if (pr.reviewSignalsPassed === true) return true;
  if (pr.policy?.dependabot) return hasLabel(pr, 'deps-review-passed');
  return (
    hasLabel(pr, 'ai-review-passed') && hasLabel(pr, 'security-review-passed')
  );
}

/** Labels that signal a PR needs project-manager attention. Subset of REVIEW_BLOCKER_LABELS plus flow labels. */
const PM_ATTENTION_LABELS = [
  'flow/finalizer-dispatched',
  'flow/manual-only',
  'flow/checks-failed',
  'flow/checks-pending',
  'ai-review-concerns',
  'security-review-concerns',
  'deps-review-manual',
  'deps-review-blocked',
  'antigravity-review-concerns',
];

/** Labels that outright block PR review/approval. Subset of PM_ATTENTION_LABELS. */
const REVIEW_BLOCKER_LABELS = PM_ATTENTION_LABELS.filter(
  (l) =>
    l.startsWith('ai-') ||
    l.startsWith('security-') ||
    l.startsWith('deps-') ||
    l.startsWith('antigravity-'),
);

function hasReviewBlocker(pr) {
  return (
    REVIEW_BLOCKER_LABELS.some((label) => hasLabel(pr, label)) ||
    pr.externalReview?.state === 'blocked' ||
    (pr.reviewBlockers ?? []).length > 0
  );
}

function needsProjectManagerAttention(pr) {
  const labels = normalizeLabels(pr.labels);
  return PM_ATTENTION_LABELS.some((label) => labels.includes(label));
}

function selectPrInspectionCandidates(prs, limit) {
  const sorted = sortNewest(prs);
  const byNumber = new Map();
  for (const pr of sorted.slice(0, Number(limit ?? 10))) {
    byNumber.set(pr.number, pr);
  }
  for (const pr of sorted) {
    if (needsProjectManagerAttention(pr)) byNumber.set(pr.number, pr);
  }
  return [...byNumber.values()];
}

function isManualOnly(pr) {
  return (
    pr.manualOnly === true ||
    hasLabel(pr, 'flow/manual-only') ||
    pr.finalizer?.decision === 'manual_only'
  );
}

function hasMaintainerApproval(pr) {
  if (hasLabel(pr, 'maintainer-approved')) return true;
  return (pr.reviews ?? []).some(
    (review) =>
      String(review.state ?? '').toUpperCase() === 'APPROVED' &&
      ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(authorAssociation(review)),
  );
}

/**
 * Returns true if `labelName` on `pr` was updated after `timestamp`.
 *
 * **Undated labels are treated as active** — if `gh pr view --json labels` omits
 * `updatedAt` (or the field is absent), the function returns `true`. This
 * behavioral contract ensures that missing timestamps never silently unblock
 * a PR. All callers (e.g. `hasMaintainerRejection`) inherit this guarantee.
 */
function labelUpdatedAfter(pr, labelName, timestamp) {
  const since = parseDate(timestamp);
  if (!since) return false;
  return labelObjects(pr.labels).some((label) => {
    if (label.name !== labelName) return false;
    const updatedAt = parseDate(label.updatedAt ?? label.updated_at);
    // gh pr view --json labels omits label timestamps, so an undated label is
    // treated as active: needs-review must keep blocking direct merge in prod.
    return updatedAt ? updatedAt > since : true;
  });
}

function hasMaintainerRejection(pr, readySince = '') {
  if (hasLabel(pr, 'do-not-merge')) return true;
  if (hasLabel(pr, 'needs-review')) {
    if (!readySince || labelUpdatedAfter(pr, 'needs-review', readySince)) {
      return true;
    }
  }

  const reviewRejected = (pr.reviews ?? []).some(
    (review) =>
      String(review.state ?? '').toUpperCase() === 'CHANGES_REQUESTED' &&
      (!review.commit_id ||
        review.commit_id === (pr.headRefOid ?? pr.headSha ?? '') ||
        review.commitId === (pr.headRefOid ?? pr.headSha ?? '')) &&
      ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(authorAssociation(review)),
  );
  if (reviewRejected) return true;

  return (pr.comments ?? []).some(
    (comment) =>
      String(comment.body ?? '').includes('project-manager: hold') &&
      ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(authorAssociation(comment)),
  );
}

function activeRun(pr, key) {
  return Boolean(pr.runs?.[key]?.active || pr[key]?.active);
}

function normalizeConclusion(value) {
  return String(value ?? '').toLowerCase();
}

function repairRunFailure(run) {
  if (run?.active) return null;
  const latest = run?.latest;
  if (!latest || latest.noop === true) return null;
  const outcome = normalizeConclusion(latest.outcome);
  const conclusion = normalizeConclusion(latest.conclusion);
  if (
    [
      'failed',
      'validation_failed_not_pushed',
      'push_rejected',
      'ancestry_failed',
    ].includes(outcome)
  ) {
    return latest.failureSummary ?? latest.outcome;
  }
  if (FAILURE_CONCLUSIONS.has(conclusion)) {
    return latest.failureSummary ?? latest.conclusion;
  }
  if (
    conclusion === 'cancelled' &&
    Number(run.cancelledCount ?? 0) >= CANCELLED_ESCALATION_THRESHOLD &&
    !run.active
  ) {
    return (
      latest.failureSummary ??
      `repair workflow cancelled ${run.cancelledCount} times for this head`
    );
  }
  return null;
}

function failedRepairRun(pr) {
  const candidates = [
    ['fix-pr.yml', pr.runs?.fixPr],
    ['fix-issue.yml', pr.runs?.fixIssue],
    ['fix-review.yml', pr.runs?.fixReview],
    ['rebase-pr.yml', pr.runs?.rebasePr],
    ['_auto-fix-ci.yml', pr.runs?.autoFixCi],
  ];

  for (const [workflow, run] of candidates) {
    const failureSummary = repairRunFailure(run);
    if (failureSummary) return { workflow, ...run.latest, failureSummary };
  }

  return null;
}

function failureFingerprint(run) {
  return String(
    run?.fingerprint ??
      run?.databaseId ??
      run?.id ??
      run?.url ??
      [
        run?.workflow,
        run?.headSha,
        run?.outcome,
        run?.failureSummary,
        run?.conclusion,
      ]
        .filter(Boolean)
        .join(':'),
  )
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function escalationExists(pr, run) {
  if (!run) return false;
  const runId = String(run.databaseId ?? run.id ?? run.url ?? '');
  const workflow = String(run.workflow ?? '').toLowerCase();
  const headSha = String(
    run.headSha ?? pr.headRefOid ?? pr.headSha ?? '',
  ).toLowerCase();
  const fingerprint = failureFingerprint(run);
  return (pr.comments ?? []).some((comment) => {
    const body = String(comment.body ?? '');
    const lower = body.toLowerCase();
    if (!body.includes(CLAUDE_ESCALATION_MARKER)) return false;
    if (runId && body.includes(runId)) return true;
    return (
      (!workflow || lower.includes(workflow)) &&
      (!headSha || lower.includes(headSha)) &&
      (!fingerprint || lower.includes(fingerprint))
    );
  });
}

function latestRebaseNoop(pr) {
  const latest = pr.rebase?.latest ?? pr.runs?.rebasePr?.latest ?? null;
  const body = String(latest?.body ?? pr.latestRebaseSummary ?? '');
  return (
    latest?.noop === true ||
    latest?.rebaseMovedHead === false ||
    latest?.rebase_moved_head === false ||
    body.includes('Pushed: no (no changes after rebase)')
  );
}

function staleCodeReviewNeedsRebase(pr, now) {
  const committedAt =
    pr.headCommittedAt ?? pr.head?.committedDate ?? pr.updatedAt ?? '';
  const stale =
    pr.codeReview?.stale === true ||
    pr.codeReviewStale === true ||
    (pr.codeReview?.latest?.headSha &&
      pr.codeReview.latest.headSha !== (pr.headRefOid ?? pr.headSha));
  return (
    stale &&
    isOlderThan(committedAt, now, 5) &&
    !checksFailed(pr) &&
    !latestRebaseNoop(pr) &&
    !activeRun(pr, 'rebasePr')
  );
}

function recentCommandCommentExists(pr, command, now, hours = 1) {
  const commands = Array.isArray(command) ? command : [command];
  return (pr.comments ?? []).some((comment) => {
    if (!commands.includes(String(comment.body ?? '').trim())) return false;
    const association = authorAssociation(comment);
    const authorType = comment.author?.type ?? comment.user?.type ?? '';
    const trusted =
      !authorType ||
      authorType !== 'Bot' ||
      ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(association);
    if (!trusted) return false;
    const createdAt = comment.createdAt ?? comment.created_at ?? '';
    if (!parseDate(createdAt)) return false;
    return hoursBetween(createdAt, now) < hours;
  });
}

function isOpenPr(pr) {
  return (
    String(pr.state ?? 'OPEN').toUpperCase() === 'OPEN' &&
    !pr.mergedAt &&
    !pr.merged_at
  );
}

const REBASE_COMMANDS = ['/rebase', '/rebase --force'];

function readySinceFor(pr, state, now) {
  if (checksPassed(pr) && reviewSignalsPassed(pr)) {
    return state.readySince || now;
  }
  return state.readySince || '';
}

function isReady(pr) {
  return checksPassed(pr) && reviewSignalsPassed(pr);
}

function finalizerAlreadyDispatched(pr, state) {
  return (
    hasLabel(pr, 'flow/finalizer-dispatched') ||
    state.lastAction === 'finalizer' ||
    Boolean(pr.finalizer?.dispatched)
  );
}

function makeCommentAction(pr, body, actionKey) {
  return {
    type: 'comment',
    target: 'pr',
    number: pr.number,
    body,
    actionKey,
    headSha: pr.headRefOid ?? pr.headSha ?? '',
  };
}

function shortHeadSha(pr) {
  return String(pr.headRefOid ?? pr.headSha ?? '').slice(0, 12) || 'unknown';
}

function buildRepairWorkflowIssue(pr, failedRun) {
  const workflow = failedRun.workflow ?? 'repair workflow';
  const headSha = pr.headRefOid ?? pr.headSha ?? '';
  return {
    title: `[project-manager] PR #${pr.number} ${workflow} failed for ${shortHeadSha(pr)}`,
    body: [
      ISSUE_MARKER,
      '',
      `Project-manager detected a failed downstream repair workflow for PR #${pr.number}.`,
      '',
      `PR: ${pr.url ?? ''}`,
      `Head SHA: ${headSha}`,
      `Workflow: ${workflow}`,
      `Run: ${failedRun.url ?? failedRun.databaseId ?? failedRun.id ?? '_n/a_'}`,
      `Observed failure: ${failedRun.failureSummary ?? failedRun.conclusion ?? failedRun.outcome ?? 'workflow failed'}`,
      `Failure fingerprint: ${failureFingerprint(failedRun)}`,
      '',
      'Project-manager will not repeat the same command loop until this workflow failure is repaired.',
    ].join('\n'),
  };
}

function makeStatePatch(pr, state, actionKey, now, extra = {}) {
  return {
    type: 'upsert-pr-state',
    number: pr.number,
    headSha: pr.headRefOid ?? pr.headSha ?? '',
    state: {
      ...state,
      readySince: extra.readySince ?? state.readySince,
      lastAction: actionKey,
      lastActionAt: now,
      mergePolicyRefusal: extra.mergePolicyRefusal ?? state.mergePolicyRefusal,
      directMergeReview:
        extra.directMergeReview ?? state.directMergeReview ?? 'not-run',
      directMergeReviewAt:
        extra.directMergeReviewAt ?? state.directMergeReviewAt ?? '',
      workflowIssueNumber:
        extra.workflowIssueNumber ?? state.workflowIssueNumber ?? '',
      workflowIssueUrl: extra.workflowIssueUrl ?? state.workflowIssueUrl ?? '',
      blockedSince: extra.blockedSince ?? state.blockedSince ?? '',
      blockedEscalatedAt:
        extra.blockedEscalatedAt ?? state.blockedEscalatedAt ?? '',
      depsReviewRedispatchedAt:
        extra.depsReviewRedispatchedAt ?? state.depsReviewRedispatchedAt ?? '',
      duplicateFlaggedAt:
        extra.duplicateFlaggedAt ?? state.duplicateFlaggedAt ?? '',
      ciRerunAt: extra.ciRerunAt ?? state.ciRerunAt ?? '',
      policyRerunAt: extra.policyRerunAt ?? state.policyRerunAt ?? '',
      alignmentFixRounds: toNumber(
        extra.alignmentFixRounds ?? state.alignmentFixRounds,
        0,
      ),
      alignmentVetoExpiresAt:
        extra.alignmentVetoExpiresAt ?? state.alignmentVetoExpiresAt ?? '',
      alignmentEscalatedAt:
        extra.alignmentEscalatedAt ?? state.alignmentEscalatedAt ?? '',
      fixReviewRounds: toNumber(
        extra.fixReviewRounds ?? state.fixReviewRounds,
        0,
      ),
      fixReviewEscalatedAt:
        extra.fixReviewEscalatedAt ?? state.fixReviewEscalatedAt ?? '',
      draftEscalatedAt: extra.draftEscalatedAt ?? state.draftEscalatedAt ?? '',
      cooldowns: {
        ...(state.cooldowns ?? {}),
        [actionKey]: now,
      },
    },
  };
}

function buildWorkflowIssue(pr, readySince) {
  return {
    title: `[project-manager] PR #${pr.number} ready but not merged`,
    body: [
      ISSUE_MARKER,
      '',
      `PR #${pr.number} was ready for merge for more than 1 hour but PR-flow/finalizer did not merge it.`,
      '',
      `PR: ${pr.url ?? ''}`,
      `Head SHA: ${pr.headRefOid ?? pr.headSha ?? ''}`,
      `Ready since: ${readySince}`,
      'Required checks: passed',
      'Review signals: passed',
      `Finalizer state: ${pr.finalizer?.state ?? pr.runs?.finalizer?.latest?.conclusion ?? 'unknown'}`,
      `PR-flow state: ${normalizeLabels(pr.labels).find((label) => label.startsWith('flow/')) ?? 'unknown'}`,
      '',
      'Project-manager will attempt a direct merge after its review if safe.',
    ].join('\n'),
  };
}

function directMergeReviewDecision(pr, state) {
  // Live review (injected from the workflow run) wins; otherwise consult the
  // persisted sticky-state decision so prior review verdicts are honored
  // across runs instead of being write-only.
  const review = pr.projectManagerReview ?? state?.directMergeReview;
  if (!review) return { decision: 'not-run' };
  if (typeof review === 'string') return { decision: review };
  return review;
}

function stalledReadyAction(pr, state, readySince, now) {
  if (!readySince || hoursBetween(readySince, now) < 1) return null;
  if (pr.autoMergeRequest) return null;
  if (hasMaintainerRejection(pr, readySince)) return null;

  const issue = buildWorkflowIssue(pr, readySince);
  const review = directMergeReviewDecision(pr, state);
  const actions = [
    {
      type: 'create-or-reuse-issue',
      title: issue.title,
      body: issue.body,
      labels: ['auto-fix', 'ci-failure'],
      actionKey: 'workflow-issue',
      pr: pr.number,
      headSha: pr.headRefOid ?? pr.headSha ?? '',
    },
    {
      type: 'comment',
      target: 'issue',
      issueSelector: { title: issue.title },
      body: '/fix',
      actionKey: 'workflow-issue-fix',
    },
  ];

  if (review.decision === 'merge') {
    actions.push({
      type: 'merge-pr',
      number: pr.number,
      method: 'squash',
      actionKey: 'direct-merge',
      headSha: pr.headRefOid ?? pr.headSha ?? '',
    });
  } else {
    actions.push({
      type: 'direct-merge-review-required',
      number: pr.number,
      headSha: pr.headRefOid ?? pr.headSha ?? '',
      actionKey: 'direct-merge-review',
      readySince,
      prompt:
        'Run kos-project-manager read-only PR review before direct merge.',
    });
  }

  actions.push(
    makeStatePatch(pr, state, 'direct-merge', now, {
      readySince,
      directMergeReview: review.decision ?? 'not-run',
      directMergeReviewAt: review.decision ? now : '',
    }),
  );

  return {
    type: 'compound',
    actionKey: 'direct-merge',
    number: pr.number,
    actions,
  };
}

function manualOnlyAction(pr, state, readySince, now) {
  if (!isManualOnly(pr) || !isReady(pr)) return null;
  if (hasMaintainerRejection(pr, readySince)) return null;

  const approved = hasMaintainerApproval(pr);
  const agedOut = readySince && hoursBetween(readySince, now) >= 8;
  if (!approved && !agedOut) return null;

  const review = directMergeReviewDecision(pr, state);
  if (review.decision !== 'merge') {
    return {
      type: 'direct-merge-review-required',
      number: pr.number,
      headSha: pr.headRefOid ?? pr.headSha ?? '',
      actionKey: 'manual-direct-merge-review',
      prompt:
        'Run kos-project-manager read-only PR review before manual-only direct merge.',
      statePatch: makeStatePatch(pr, state, 'direct-merge', now, {
        readySince,
        directMergeReview: review.decision ?? 'not-run',
        directMergeReviewAt: review.decision ? now : '',
      }),
    };
  }

  return {
    type: 'compound',
    actionKey: 'manual-direct-merge',
    number: pr.number,
    actions: [
      makeCommentAction(
        pr,
        [
          'Project-manager review passed for this manual-only PR.',
          '',
          `Decision: ${review.reason ?? 'merge'}`,
        ].join('\n'),
        'direct-merge-comment',
      ),
      {
        type: 'merge-pr',
        number: pr.number,
        method: 'squash',
        actionKey: 'direct-merge',
        headSha: pr.headRefOid ?? pr.headSha ?? '',
      },
      makeStatePatch(pr, state, 'direct-merge', now, {
        readySince,
        directMergeReview: 'merge',
        directMergeReviewAt: now,
      }),
    ],
  };
}

function alignmentModeOf(options) {
  return String(options?.alignmentMode ?? 'off').toLowerCase() === 'enforce'
    ? 'enforce'
    : 'off';
}

function changedFilePaths(pr) {
  return (pr.files ?? pr.changedFiles ?? [])
    .map((file) => (typeof file === 'string' ? file : file.path))
    .filter(Boolean);
}

function touchesGithubPaths(paths) {
  return paths.some((filePath) => filePath.startsWith('.github/'));
}

function touchesProtectedCorePaths(
  paths,
  protectedPaths = PROTECTED_MERGE_AUTHORITY_PATHS,
) {
  return paths.some((filePath) =>
    protectedPaths.some((entry) => filePath.startsWith(entry)),
  );
}

function isDependabotPr(pr) {
  return (
    pr.policy?.dependabot === true ||
    String(pr.headRefName ?? '').startsWith('dependabot/')
  );
}

function classifyPrForAlignment(pr) {
  const branch = String(pr.headRefName ?? '');
  if (branch.startsWith('claude-gsd-planning-execute-')) return 'gsd-execution';
  if (
    branch.startsWith('claude-planning-pr-') ||
    branch.startsWith('claude-workflow-optimize-')
  ) {
    return 'planning';
  }
  if (branch.startsWith('claude-audit-')) return 'audit-fix';
  if (isDependabotPr(pr)) return 'dependency';
  if (
    branch.startsWith('claude-fix-issue-') ||
    branch.startsWith('claude-auto-fix-ci-')
  ) {
    return 'issue-fix';
  }
  if (touchesGithubPaths(changedFilePaths(pr))) return 'workflow-automation';
  return 'general';
}

/**
 * Returns true when every `needs-review` labeled event happened at PR
 * creation time (automation self-classification), so the label is a
 * manual-only marker rather than a maintainer rejection. Missing or empty
 * event data returns false: an unexplained needs-review keeps blocking.
 */
function creationTimeAutomationNeedsReview(pr) {
  const events = pr.needsReviewLabelEvents;
  if (!Array.isArray(events) || events.length === 0) return false;
  const createdAt = parseDate(pr.createdAt);
  if (!createdAt) return false;
  const toleranceMs = 15 * 60 * 1000;
  return events.every((event) => {
    const at = parseDate(event.createdAt ?? event.created_at);
    if (!at) return false;
    return at.getTime() - createdAt.getTime() <= toleranceMs;
  });
}

function hasAlignmentRejection(pr, readySince) {
  if (hasLabel(pr, 'needs-review') && creationTimeAutomationNeedsReview(pr)) {
    const withoutNeedsReview = {
      ...pr,
      labels: labelObjects(pr.labels).filter(
        (label) => label.name !== 'needs-review',
      ),
    };
    return hasMaintainerRejection(withoutNeedsReview, readySince);
  }
  return hasMaintainerRejection(pr, readySince);
}

function alignmentReady(pr) {
  if (isReady(pr)) return true;
  // A dependency-review "manual" verdict is a request for exactly this
  // judgment call, so it counts as a present review signal here.
  return (
    isDependabotPr(pr) && checksPassed(pr) && hasLabel(pr, 'deps-review-manual')
  );
}

function dependabotManualOnlyBlocker(pr) {
  if (!isDependabotPr(pr)) return false;
  if (pr.externalReview?.state === 'blocked') return false;
  if ((pr.reviewBlockers ?? []).length > 0) return false;
  const blockers = REVIEW_BLOCKER_LABELS.filter((label) => hasLabel(pr, label));
  return blockers.length === 1 && blockers[0] === 'deps-review-manual';
}

function alignmentContext(pr, state, readySince, now) {
  const paths = changedFilePaths(pr);
  return {
    number: pr.number,
    url: pr.url ?? '',
    title: pr.title ?? '',
    headSha: pr.headRefOid ?? pr.headSha ?? '',
    prClass: classifyPrForAlignment(pr),
    touchesGithub: touchesGithubPaths(paths),
    protectedCore: touchesProtectedCorePaths(paths),
    crossRepository: pr.isCrossRepository === true,
    approved: hasMaintainerApproval(pr),
    fixRounds: toNumber(state.alignmentFixRounds, 0),
    maxFixRounds: MAX_ALIGNMENT_FIX_ROUNDS,
    vetoExpiresAt: state.alignmentVetoExpiresAt || '',
    vetoWindowHours: ALIGNMENT_VETO_WINDOW_HOURS,
    mention: ALIGNMENT_MENTION,
    readySince,
    now,
    state,
  };
}

function alignmentPrRef(ctx) {
  return { number: ctx.number, headRefOid: ctx.headSha };
}

function alignmentStatePatch(ctx, actionKey, extra = {}) {
  return makeStatePatch(alignmentPrRef(ctx), ctx.state, actionKey, ctx.now, {
    readySince: ctx.readySince,
    ...extra,
  });
}

function alignmentVetoExpired(ctx) {
  return Boolean(
    ctx.vetoExpiresAt && hoursBetween(ctx.vetoExpiresAt, ctx.now) >= 0,
  );
}

function formatAlignmentFindings(review) {
  return (review?.findings ?? [])
    .map((finding) => {
      const title = String(finding?.title ?? '').trim();
      const detail = String(finding?.detail ?? '').trim();
      const suggested = String(finding?.suggested_action ?? '').trim();
      const parts = [title, detail].filter(Boolean).join(': ');
      if (!parts) return '';
      return suggested ? `- ${parts} (suggested: ${suggested})` : `- ${parts}`;
    })
    .filter(Boolean);
}

function alignmentEscalationActions(ctx, review, cause) {
  const issueTitle = `[project-manager] PR #${ctx.number} needs human decision (alignment review)`;
  const risks = (review?.risks ?? []).map((risk) => `- ${risk}`);
  const findings = formatAlignmentFindings(review);
  const humanAction = String(review?.required_human_action ?? '').trim();
  const details = [
    `Cause: ${cause}`,
    review?.reason ? `Review reason: ${review.reason}` : '',
    ...(risks.length > 0 ? ['', 'Risks:', ...risks] : []),
    ...(findings.length > 0 ? ['', 'Findings:', ...findings] : []),
    ...(humanAction ? ['', `Required human action: ${humanAction}`] : []),
  ].filter((line) => line !== null);
  return [
    makeCommentAction(
      alignmentPrRef(ctx),
      [
        ALIGNMENT_ESCALATION_MARKER,
        `${ctx.mention} the project-manager alignment review needs your decision on this PR.`,
        '',
        ...details,
        '',
        'To merge: approve the PR or comment `/approve`.',
        'To reject: add `do-not-merge` or comment `project-manager: hold`.',
      ].join('\n'),
      'alignment-escalation',
    ),
    {
      type: 'create-or-reuse-issue',
      title: issueTitle,
      body: [
        ISSUE_MARKER,
        '',
        `The project-manager alignment review escalated PR #${ctx.number} to a human.`,
        '',
        `PR: ${ctx.url}`,
        `Head SHA: ${ctx.headSha}`,
        `Class: ${ctx.prClass}`,
        ...details,
        '',
        'Close this issue after handling the PR.',
      ].join('\n'),
      labels: ['pm-escalation'],
      actionKey: 'alignment-escalation-issue',
      pr: ctx.number,
      headSha: ctx.headSha,
    },
    alignmentStatePatch(ctx, 'alignment-escalation', {
      alignmentEscalatedAt: ctx.now,
      directMergeReview: review?.decision ?? ctx.state.directMergeReview,
      directMergeReviewAt: review?.decision ? ctx.now : '',
    }),
  ];
}

function alignmentMergeActions(ctx, review) {
  return [
    makeCommentAction(
      alignmentPrRef(ctx),
      [
        'Project-manager alignment review passed for this manual-only PR.',
        '',
        `Class: ${ctx.prClass}`,
        `Decision: ${review?.reason ?? 'merge'}`,
      ].join('\n'),
      'alignment-merge-comment',
    ),
    {
      type: 'merge-pr',
      number: ctx.number,
      method: 'squash',
      actionKey: 'direct-merge',
      headSha: ctx.headSha,
    },
    alignmentStatePatch(ctx, 'direct-merge', {
      directMergeReview: 'merge',
      directMergeReviewAt: ctx.now,
    }),
  ];
}

function alignmentVetoStartActions(ctx, review) {
  const start = parseDate(ctx.now) ?? new Date(DEFAULT_NOW);
  const expiresAt = new Date(
    start.getTime() + ctx.vetoWindowHours * 60 * 60 * 1000,
  ).toISOString();
  return [
    makeCommentAction(
      alignmentPrRef(ctx),
      [
        ALIGNMENT_VETO_MARKER,
        `${ctx.mention} the alignment review approved this workflow-touching PR for merge.`,
        '',
        `The diff touches \`.github/**\`, so merge is scheduled after a ${ctx.vetoWindowHours}h veto window (expires ${expiresAt}).`,
        review?.reason ? `Reason: ${review.reason}` : '',
        '',
        'To veto: add `do-not-merge` or comment `project-manager: hold`.',
        'To merge sooner: approve the PR or comment `/approve`.',
      ]
        .filter((line) => line !== null)
        .join('\n'),
      'alignment-veto-comment',
    ),
    alignmentStatePatch(ctx, 'alignment-veto', {
      directMergeReview: 'merge',
      directMergeReviewAt: ctx.now,
      alignmentVetoExpiresAt: expiresAt,
    }),
  ];
}

function alignmentFixActions(ctx, review) {
  const findings = formatAlignmentFindings(review);
  return [
    makeCommentAction(
      alignmentPrRef(ctx),
      [
        ALIGNMENT_FINDINGS_MARKER,
        `Project-manager alignment review requests fixes (round ${ctx.fixRounds + 1}/${ctx.maxFixRounds}).`,
        '',
        review?.reason ? `Reason: ${review.reason}` : '',
        ...(findings.length > 0 ? ['', 'Findings:', ...findings] : []),
      ]
        .filter((line) => line !== null)
        .join('\n'),
      'alignment-findings',
    ),
    makeCommentAction(alignmentPrRef(ctx), '/fix-review', 'alignment-fix'),
    alignmentStatePatch(ctx, 'alignment-fix', {
      directMergeReview: 'request_fixes',
      directMergeReviewAt: ctx.now,
      alignmentFixRounds: ctx.fixRounds + 1,
    }),
  ];
}

/**
 * Maps an alignment review decision to the concrete actions for a
 * manual-only PR. Shared by the plan phase (stored/live verdicts) and the
 * apply phase (verdict returned by the review step in the same run).
 * Returns null when nothing should happen yet (open veto window).
 */
function alignmentActionsForDecision(ctx, review) {
  if (ctx.protectedCore) {
    return {
      actionKey: 'alignment-escalation',
      actions: alignmentEscalationActions(
        ctx,
        review,
        'PR touches protected merge-authority paths; auto-merge is never allowed here.',
      ),
    };
  }
  if (ctx.crossRepository) {
    return {
      actionKey: 'alignment-escalation',
      actions: alignmentEscalationActions(
        ctx,
        review,
        'Cross-repository PR requires a human merge decision.',
      ),
    };
  }

  const decision = review?.decision;
  if (decision === 'merge') {
    if (ctx.touchesGithub && !ctx.approved) {
      if (!ctx.vetoExpiresAt) {
        return {
          actionKey: 'alignment-veto',
          actions: alignmentVetoStartActions(ctx, review),
        };
      }
      if (!alignmentVetoExpired(ctx)) return null;
    }
    return {
      actionKey: 'manual-direct-merge',
      actions: alignmentMergeActions(ctx, review),
    };
  }
  if (decision === 'request_fixes') {
    if (ctx.fixRounds >= ctx.maxFixRounds) {
      return {
        actionKey: 'alignment-escalation',
        actions: alignmentEscalationActions(
          ctx,
          review,
          `Alignment fix-round cap reached (${ctx.fixRounds}/${ctx.maxFixRounds}).`,
        ),
      };
    }
    return {
      actionKey: 'alignment-fix',
      actions: alignmentFixActions(ctx, review),
    };
  }
  return {
    actionKey: 'alignment-escalation',
    actions: alignmentEscalationActions(
      ctx,
      review,
      'Alignment review returned hold.',
    ),
  };
}

function alignmentFixNoop(pr, state) {
  if (activeRun(pr, 'fixReview')) return false;
  const latest = pr.fixReview?.latest ?? pr.runs?.fixReview?.latest;
  if (!latest || latest.noop !== true) return false;
  const at = parseDate(latest.updatedAt ?? latest.createdAt);
  const dispatchedAt = parseDate(state.lastActionAt);
  return Boolean(at && dispatchedAt && at > dispatchedAt);
}

function alignmentCompound(pr, result) {
  if (!result) return null;
  return {
    type: 'compound',
    actionKey: result.actionKey,
    number: pr.number,
    actions: result.actions,
  };
}

function alignmentManualOnlyAction(pr, state, readySince, now) {
  if (!isManualOnly(pr) || !alignmentReady(pr)) return null;
  if (hasAlignmentRejection(pr, readySince)) return null;
  if (state.alignmentEscalatedAt) return null;

  const ctx = alignmentContext(pr, state, readySince, now);
  const review = directMergeReviewDecision(pr, state);
  const live = Boolean(pr.projectManagerReview);

  if (review.decision === 'merge') {
    return alignmentCompound(pr, alignmentActionsForDecision(ctx, review));
  }
  if (review.decision === 'request_fixes') {
    if (live) {
      return alignmentCompound(pr, alignmentActionsForDecision(ctx, review));
    }
    // A fix round is already dispatched for this head; escalate only when
    // the fixer finished as a no-op (fixer and reviewer disagree).
    if (alignmentFixNoop(pr, state)) {
      return alignmentCompound(pr, {
        actionKey: 'alignment-escalation',
        actions: alignmentEscalationActions(
          ctx,
          review,
          'Alignment review requested fixes but fix-review found nothing to change.',
        ),
      });
    }
    return null;
  }
  if (review.decision === 'hold') {
    return alignmentCompound(pr, alignmentActionsForDecision(ctx, review));
  }

  return {
    type: 'direct-merge-review-required',
    number: pr.number,
    headSha: ctx.headSha,
    actionKey: 'alignment-review',
    prompt:
      'Run the kos-project-manager alignment review before closing the manual-only gate.',
    readySince,
    alignmentCtx: ctx,
    statePatch: makeStatePatch(pr, state, 'alignment-review', now, {
      readySince,
    }),
  };
}

const BLOCKED_ESCALATION_HOURS = 72;
// A PR that passed checks and both reviews is waiting on nothing but a human
// decision; surfacing that deserves hours, not days.
const READY_BLOCKED_ESCALATION_HOURS = 4;
const BLOCKED_ESCALATION_LABELS = [
  'needs-review',
  'deps-review-manual',
  'deps-review-blocked',
  'flow/review-failed',
];
const BLOCKED_ESCALATION_MARKER = '<!-- project-manager-blocked-escalation -->';
const ATTENTION_DIGEST_TITLE =
  '[project-manager] Attention: PRs blocked on maintainer';

function attentionDigestActions(pr, entryBody) {
  return [
    {
      type: 'create-or-reuse-issue',
      title: ATTENTION_DIGEST_TITLE,
      body: [
        ISSUE_MARKER,
        '',
        'PRs waiting on maintainer attention, escalated by project-manager.',
        'One comment is appended per escalated PR; close this issue once the queue is handled.',
      ].join('\n'),
      labels: ['needs-review'],
      actionKey: 'attention-digest',
      pr: pr.number,
      headSha: pr.headRefOid ?? pr.headSha ?? '',
    },
    {
      type: 'comment',
      target: 'issue',
      issueSelector: { title: ATTENTION_DIGEST_TITLE },
      body: entryBody,
      actionKey: 'attention-digest-entry',
    },
  ];
}

function blockedEscalationLabels(pr) {
  // do-not-merge is an explicit human hold; never remind about it.
  if (hasLabel(pr, 'do-not-merge')) return [];
  return BLOCKED_ESCALATION_LABELS.filter((label) => hasLabel(pr, label));
}

function blockedClockPatch(pr, state, readySince, now) {
  if (blockedEscalationLabels(pr).length === 0) return null;
  if (state.blockedSince) return null;
  return makeStatePatch(pr, state, 'blocked-clock', now, {
    readySince,
    blockedSince: now,
  });
}

function blockedEscalationAction(pr, state, now) {
  const blocked = blockedEscalationLabels(pr);
  if (blocked.length === 0) return null;
  if (!state.blockedSince) return null;
  const escalationHours =
    checksPassed(pr) && reviewSignalsPassed(pr)
      ? READY_BLOCKED_ESCALATION_HOURS
      : BLOCKED_ESCALATION_HOURS;
  if (hoursBetween(state.blockedSince, now) < escalationHours) {
    return null;
  }

  // A deps-review-manual verdict can be transient (context-starved run):
  // redispatch dependency review once per head before asking a human.
  if (
    blocked.includes('deps-review-manual') &&
    !state.depsReviewRedispatchedAt
  ) {
    return {
      type: 'compound',
      actionKey: 'deps-review-redispatch',
      reason:
        'deps-review-manual persisted past the escalation window; redispatching dependency review once before escalating.',
      number: pr.number,
      actions: [
        {
          type: 'dispatch-workflow',
          workflow: 'dependency-review.yml',
          ref: pr.baseRefName ?? 'main',
          inputs: {
            pr_number: String(pr.number),
            head_sha: pr.headRefOid ?? pr.headSha ?? '',
            base_ref: pr.baseRefName ?? 'main',
          },
          actionKey: 'deps-review-redispatch',
        },
        makeStatePatch(pr, state, 'deps-review-redispatch', now, {
          depsReviewRedispatchedAt: now,
        }),
      ],
    };
  }

  if (state.blockedEscalatedAt) return null;

  const blockedHours = hoursBetween(state.blockedSince, now);
  const blockedFor =
    blockedHours >= 24
      ? `${Math.floor(blockedHours / 24)} day(s)`
      : `${Math.floor(blockedHours)} hour(s)`;
  return {
    type: 'compound',
    actionKey: 'blocked-escalation',
    reason: `Blocking labels (${blocked.join(', ')}) persisted ${blockedFor} with no maintainer action; escalating once per head.`,
    number: pr.number,
    actions: [
      makeCommentAction(
        pr,
        [
          BLOCKED_ESCALATION_MARKER,
          `This PR has been waiting on a maintainer for ${blockedFor} (labels: ${blocked.join(', ')}).`,
          '',
          'To unblock: approve the PR or remove the blocking label.',
          'Add `do-not-merge` to hold it deliberately and silence this reminder.',
        ].join('\n'),
        'blocked-escalation',
      ),
      ...attentionDigestActions(
        pr,
        `PR #${pr.number} blocked on ${blocked.join(', ')} for ${blockedFor}: ${pr.url ?? ''}`,
      ),
      makeStatePatch(pr, state, 'blocked-escalation', now, {
        blockedEscalatedAt: now,
      }),
    ],
  };
}

const DRAFT_ESCALATION_DAYS = 3;
const DRAFT_ESCALATION_MARKER = '<!-- project-manager-draft-escalation -->';

// Automation drafts (docs-drift, workflow-health-optimize) have no promotion
// path: nothing ever marks them ready, merges, or closes them, so without a
// reminder they sit open indefinitely. One escalation per PR after the age
// threshold; a human then promotes, merges the report manually, or closes it.
function draftAgingAction(pr, state, now) {
  if (!pr.isDraft || !isAutomationPr(pr)) return null;
  if (hasLabel(pr, 'do-not-merge')) return null;
  if (state.draftEscalatedAt) return null;
  const createdAt = pr.createdAt ?? pr.created_at ?? '';
  if (!createdAt) return null;
  const ageHours = hoursBetween(createdAt, now);
  if (ageHours < DRAFT_ESCALATION_DAYS * 24) return null;

  const days = Math.floor(ageHours / 24);
  return {
    type: 'compound',
    actionKey: 'draft-escalation',
    reason: `Automation draft PR has been open ${days} day(s) with no promotion path; escalating once.`,
    number: pr.number,
    actions: [
      makeCommentAction(
        pr,
        [
          DRAFT_ESCALATION_MARKER,
          `This automation draft has been open for ${days} day(s).`,
          '',
          'Drafts are never merged automatically. To resolve it:',
          '- mark it ready for review to enter the normal merge flow, or',
          '- apply/close it manually if the report is stale.',
          'Add `do-not-merge` to keep it open deliberately and silence this reminder.',
        ].join('\n'),
        'draft-escalation',
      ),
      ...attentionDigestActions(
        pr,
        `PR #${pr.number} is an automation draft open ${days} day(s): ${pr.url ?? ''}`,
      ),
      makeStatePatch(pr, state, 'draft-escalation', now, {
        draftEscalatedAt: now,
      }),
    ],
  };
}

function latestWorkflowRunForHead(pr, workflowRuns, workflowFile) {
  const headSha = pr.headRefOid ?? pr.headSha ?? '';
  if (!headSha) return null;
  const runs = (workflowRuns ?? [])
    .filter(
      (run) =>
        workflowMatches(run, workflowFile) &&
        String(run.headSha ?? '') === headSha,
    )
    .sort((a, b) =>
      String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')),
    );
  return runs[0] ?? null;
}

function latestCiRunForHead(pr, workflowRuns) {
  return latestWorkflowRunForHead(pr, workflowRuns, 'ci.yml');
}

function ciCancelledRerunAction(pr, state, now, workflowRuns) {
  // A cancelled CI run is usually transient infrastructure (runner reboot,
  // eviction, disk pressure), not a code failure: re-run once per head
  // before the /fix repair lane treats it as a genuine failure.
  if (state.ciRerunAt) return null;
  const latest = latestCiRunForHead(pr, workflowRuns);
  if (!latest) return null;
  if (String(latest.status ?? '').toLowerCase() !== 'completed') return null;
  if (String(latest.conclusion ?? '').toLowerCase() !== 'cancelled') {
    return null;
  }
  return {
    type: 'compound',
    actionKey: 'ci-rerun',
    reason:
      'Latest CI run for this head was cancelled (transient infra); re-running once before any fix escalation.',
    number: pr.number,
    actions: [
      {
        type: 'rerun-workflow-run',
        runId: String(latest.databaseId ?? ''),
        actionKey: 'ci-rerun',
        number: pr.number,
      },
      makeStatePatch(pr, state, 'ci-rerun', now, { ciRerunAt: now }),
    ],
  };
}

// PR Policy's label-and-validate is a required check whose job body is repo
// housekeeping (label ensure, body validation); on automation PRs its
// failures are typically transient GitHub API errors (observed: HTTP 500 on
// gh label create), not code failures. Nothing re-runs the workflow for the
// head, so one hiccup parks a green PR on flow/checks-failed forever.
// Re-run once per head before the /fix repair lane engages.
function failedPolicyRerunAction(pr, state, now, workflowRuns) {
  if (state.policyRerunAt) return null;
  const failing = checkStatus(pr).failing ?? [];
  if (!failing.includes('label-and-validate')) return null;
  const latest = latestWorkflowRunForHead(pr, workflowRuns, 'pr-policy.yml');
  if (!latest) return null;
  if (String(latest.status ?? '').toLowerCase() !== 'completed') return null;
  if (String(latest.conclusion ?? '').toLowerCase() !== 'failure') return null;
  return {
    type: 'compound',
    actionKey: 'policy-rerun',
    reason:
      'PR Policy failed for this head (usually a transient API error); re-running once before any fix escalation.',
    number: pr.number,
    actions: [
      {
        type: 'rerun-workflow-run',
        runId: String(latest.databaseId ?? ''),
        actionKey: 'policy-rerun',
        number: pr.number,
      },
      makeStatePatch(pr, state, 'policy-rerun', now, { policyRerunAt: now }),
    ],
  };
}

const AUTOMATION_BRANCH_PREFIXES = [
  'claude-',
  'claude/',
  'codex/',
  'dependabot/',
];

function isAutomationPr(pr) {
  const branch = String(pr.headRefName ?? '');
  return AUTOMATION_BRANCH_PREFIXES.some((prefix) => branch.startsWith(prefix));
}

function duplicateAutomationPrActions(prs, now) {
  const groups = new Map();
  for (const pr of prs) {
    if (!isOpenPr(pr) || pr.isDraft || !isAutomationPr(pr)) continue;
    const key = String(pr.title ?? '')
      .trim()
      .toLowerCase();
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), pr]);
  }

  const actions = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort(
      (a, b) =>
        (parseDate(b.createdAt)?.getTime() ?? 0) -
        (parseDate(a.createdAt)?.getTime() ?? 0),
    );
    const canonical = sorted[0];
    for (const dup of sorted.slice(1)) {
      const state = normalizeState(dup);
      if (state.duplicateFlaggedAt) continue;
      actions.push(
        ...attentionDigestActions(
          dup,
          `PR #${dup.number} appears superseded by #${canonical.number} (same automation title): ${dup.url ?? ''}`,
        ),
        makeStatePatch(dup, state, 'duplicate-flag', now, {
          duplicateFlaggedAt: now,
        }),
      );
    }
  }
  return actions;
}

// Do not hash the PR's updatedAt, run ID, or comments: the manager itself
// changes those on a refusal. Only reconsider on meaningful merge evidence.
function mergePolicyFingerprint(pr, revision = '', alignmentMode = '') {
  const head = pr.headRefOid ?? pr.headSha;
  if (!head) return '';
  const checks = checkStatus(pr);
  const reviews = (pr.reviews ?? [])
    .filter((review) =>
      ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(
        String(review.state ?? '').toUpperCase(),
      ),
    )
    .map((review) =>
      JSON.stringify([
        review.id ?? review.databaseId ?? '',
        review.author?.login ?? review.user?.login ?? '',
        review.state,
        review.commit_id ?? review.commitId ?? review.commit?.oid ?? '',
        review.submittedAt ?? review.submitted_at ?? '',
      ]),
    )
    .sort();
  return createHash('sha256')
    .update(
      JSON.stringify([
        head,
        pr.baseRefName ?? '',
        pr.mergeable ?? '',
        pr.mergeStateStatus ?? '',
        normalizeLabels(pr.labels).sort(),
        checks.status,
        [...(checks.failing ?? checks.failed ?? [])].sort(),
        [...(checks.pending ?? [])].sort(),
        [...(checks.missing ?? [])].sort(),
        reviews,
        revision,
        alignmentMode,
      ]),
    )
    .digest('hex');
}

function withMergePolicyContext(action, context) {
  if (!action || !context) return action;
  if (action.type === 'compound') {
    return {
      ...action,
      actions: action.actions.map((child) =>
        withMergePolicyContext(child, context),
      ),
    };
  }
  if (
    action.type === 'merge-pr' ||
    action.type === 'direct-merge-review-required'
  ) {
    return { ...action, mergePolicyContext: context };
  }
  return action;
}

function decidePrAction(pr, options = {}) {
  const now = options.now ?? DEFAULT_NOW;
  const alignmentEnforced = alignmentModeOf(options) === 'enforce';
  if (!isOpenPr(pr)) return null;
  const state = normalizeState(pr);
  const readySince = readySinceFor(pr, state, now);
  const policyFingerprint = isManualOnly(pr)
    ? mergePolicyFingerprint(
        pr,
        options.mergePolicyRevision,
        alignmentModeOf(options),
      )
    : '';
  // A stored refusal only describes the merge evidence it fingerprinted.
  // Once the evidence differs, drop it so the next persisted state patch
  // clears the stale fingerprint instead of carrying it forward (where it
  // would re-suppress the PR if the evidence ever reverts to the refused
  // state without a fresh refusal).
  if (
    state.mergePolicyRefusal &&
    state.mergePolicyRefusal !== policyFingerprint
  ) {
    state.mergePolicyRefusal = '';
  }
  const withReadyState =
    readySince !== state.readySince
      ? makeStatePatch(pr, state, 'ready', now, { readySince })
      : null;

  const failedRun = failedRepairRun(pr);
  if (failedRun && !escalationExists(pr, failedRun)) {
    const issue = buildRepairWorkflowIssue(pr, failedRun);
    return {
      type: 'compound',
      actionKey: 'claude-escalation',
      reason: `${failedRun.workflow} failed for the current head; escalating instead of repeating the command loop.`,
      number: pr.number,
      actions: [
        makeCommentAction(
          pr,
          [
            CLAUDE_ESCALATION_MARKER,
            '@claude fix this workflow failure.',
            '',
            `Target: PR #${pr.number}`,
            `Head SHA: ${pr.headRefOid ?? pr.headSha ?? ''}`,
            `Workflow: ${failedRun.workflow}`,
            `Run: ${failedRun.url ?? failedRun.databaseId ?? failedRun.id ?? ''}`,
            `Observed failure: ${failedRun.failureSummary ?? failedRun.conclusion ?? 'workflow failed'}`,
            `Failure fingerprint: ${failureFingerprint(failedRun)}`,
            '',
            'Please diagnose the root cause and implement the narrowest workflow/code fix.',
          ].join('\n'),
          'claude-escalation',
        ),
        {
          type: 'create-or-reuse-issue',
          title: issue.title,
          body: issue.body,
          labels: ['auto-fix', 'ci-failure'],
          actionKey: 'workflow-issue',
          pr: pr.number,
          headSha: pr.headRefOid ?? pr.headSha ?? '',
        },
        {
          type: 'comment',
          target: 'issue',
          issueSelector: { title: issue.title },
          body: '/fix',
          actionKey: 'workflow-issue-fix',
        },
        makeStatePatch(pr, state, 'claude-escalation', now, { readySince }),
      ],
    };
  }

  const draftEscalation = draftAgingAction(pr, state, now);
  if (draftEscalation) return draftEscalation;

  if (
    (pr.mergeable === 'CONFLICTING' || pr.conflict === true) &&
    !activeRun(pr, 'rebasePr') &&
    !cooldownActive(state, 'rebase', now) &&
    !recentCommandCommentExists(pr, REBASE_COMMANDS, now)
  ) {
    return {
      type: 'compound',
      actionKey: 'rebase',
      reason: 'PR is conflicting and no same-head rebase repair is active.',
      number: pr.number,
      actions: [
        makeCommentAction(pr, '/rebase', 'rebase'),
        makeStatePatch(pr, state, 'rebase', now, { readySince }),
      ],
    };
  }

  if (
    staleCodeReviewNeedsRebase(pr, now) &&
    !cooldownActive(state, 'rebase', now) &&
    !recentCommandCommentExists(pr, REBASE_COMMANDS, now)
  ) {
    return {
      type: 'compound',
      actionKey: 'rebase',
      reason:
        'Current-head Code Review is stale and the latest rebase was not a no-op.',
      number: pr.number,
      actions: [
        makeCommentAction(pr, '/rebase', 'rebase'),
        makeStatePatch(pr, state, 'rebase', now, { readySince }),
      ],
    };
  }

  if (checksFailed(pr)) {
    const ciRerun = ciCancelledRerunAction(
      pr,
      state,
      now,
      options.workflowRuns,
    );
    if (ciRerun) return ciRerun;
    const policyRerun = failedPolicyRerunAction(
      pr,
      state,
      now,
      options.workflowRuns,
    );
    if (policyRerun) return policyRerun;
  }

  if (
    checksFailed(pr) &&
    !activeRun(pr, 'fixPr') &&
    !activeRun(pr, 'autoFixCi') &&
    !cooldownActive(state, 'fix', now) &&
    !recentCommandCommentExists(pr, '/fix', now)
  ) {
    return {
      type: 'compound',
      actionKey: 'fix',
      reason: 'Required checks are failed and no PR fix run is active.',
      number: pr.number,
      actions: [
        makeCommentAction(pr, '/fix', 'fix'),
        makeStatePatch(pr, state, 'fix', now, { readySince }),
      ],
    };
  }

  // Due blocked-PR escalation runs before /fix-review so a PR stuck on
  // deps-review-manual/-blocked stops re-triggering futile review repairs.
  const blockedEscalation = blockedEscalationAction(pr, state, now);
  if (blockedEscalation) return blockedEscalation;

  // A dependency-review "manual" verdict has no code fix; in enforce mode the
  // alignment review below judges the bump instead of a futile /fix-review.
  const fixReviewSummary = pr.fixReview?.latest ?? pr.runs?.fixReview?.latest;
  const fixReviewNoop = Boolean(fixReviewSummary?.noop);
  const fixReviewRounds = toNumber(state.fixReviewRounds, 0);
  const fixReviewExhausted =
    fixReviewNoop || fixReviewRounds >= MAX_FIX_REVIEW_ROUNDS;

  if (
    hasReviewBlocker(pr) &&
    !(alignmentEnforced && dependabotManualOnlyBlocker(pr)) &&
    !checksFailed(pr) &&
    !fixReviewExhausted &&
    !activeRun(pr, 'fixReview') &&
    !cooldownActive(state, 'fix-review', now) &&
    !recentCommandCommentExists(pr, '/fix-review', now)
  ) {
    return {
      type: 'compound',
      actionKey: 'fix-review',
      reason:
        'Review blockers are present and no same-head fix-review run is active.',
      number: pr.number,
      actions: [
        makeCommentAction(pr, '/fix-review', 'fix-review'),
        makeStatePatch(pr, state, 'fix-review', now, {
          readySince,
          fixReviewRounds: fixReviewRounds + 1,
        }),
      ],
    };
  }

  // The fixer already answered "No changes needed" for this head, or the
  // round cap was hit with the blocker still present: another /fix-review is
  // guaranteed futile. Escalate once so a human resolves the disagreement.
  if (
    hasReviewBlocker(pr) &&
    !(alignmentEnforced && dependabotManualOnlyBlocker(pr)) &&
    !checksFailed(pr) &&
    fixReviewExhausted &&
    !activeRun(pr, 'fixReview') &&
    !state.fixReviewEscalatedAt
  ) {
    const trigger = fixReviewNoop
      ? 'fix-review reported "No changes needed" while review blockers remain'
      : `fix-review round cap reached (${fixReviewRounds}/${MAX_FIX_REVIEW_ROUNDS}) with review blockers still present`;
    return {
      type: 'compound',
      actionKey: 'fix-review-escalation',
      reason: `${trigger}; escalating once per head instead of looping.`,
      number: pr.number,
      actions: [
        makeCommentAction(
          pr,
          [
            BLOCKED_ESCALATION_MARKER,
            `Automated review-fix loop stopped: ${trigger}.`,
            '',
            'A human decision is needed: either dismiss the review concerns',
            '(re-run `/review` after fixing findings manually) or merge/close the PR.',
          ].join('\n'),
          'fix-review-escalation',
        ),
        ...attentionDigestActions(
          pr,
          `PR #${pr.number} stuck in the review-fix loop (${trigger}): ${pr.url ?? ''}`,
        ),
        makeStatePatch(pr, state, 'fix-review-escalation', now, {
          readySince,
          fixReviewEscalatedAt: now,
        }),
      ],
    };
  }

  if (
    isReady(pr) &&
    !isManualOnly(pr) &&
    !finalizerAlreadyDispatched(pr, state) &&
    !activeRun(pr, 'finalizer') &&
    !cooldownActive(state, 'finalizer', now)
  ) {
    return {
      type: 'compound',
      actionKey: 'finalizer',
      reason:
        'Required checks and review signals passed; finalizer remains the preferred merge path.',
      number: pr.number,
      actions: [
        {
          type: 'dispatch-workflow',
          workflow: 'pr-finalizer.yml',
          ref: pr.baseRefName ?? 'main',
          inputs: {
            pr_number: String(pr.number),
            head_sha: pr.headRefOid ?? pr.headSha ?? '',
            base_ref: pr.baseRefName ?? 'main',
            orchestrated: 'true',
            dry_run: 'false',
          },
          actionKey: 'finalizer',
        },
        makeStatePatch(pr, state, 'finalizer', now, { readySince }),
      ],
    };
  }

  if (
    isReady(pr) &&
    !isManualOnly(pr) &&
    !cooldownActive(state, 'direct-merge', now)
  ) {
    const stalled = stalledReadyAction(pr, state, readySince, now);
    if (stalled) return stalled;
  }

  if (policyFingerprint && state.mergePolicyRefusal === policyFingerprint) {
    return withReadyState;
  }
  const manual = alignmentEnforced
    ? alignmentManualOnlyAction(pr, state, readySince, now)
    : manualOnlyAction(pr, state, readySince, now);
  if (manual) {
    const refusal = policyFingerprint
      ? makeStatePatch(pr, state, 'merge-policy-refused', now, {
          readySince,
          mergePolicyRefusal: policyFingerprint,
          directMergeReview: 'not-run',
          directMergeReviewAt: '',
          alignmentVetoExpiresAt: '',
        })
      : null;
    return withMergePolicyContext(manual, refusal);
  }

  const blockedClock = blockedClockPatch(pr, state, readySince, now);
  if (blockedClock) return blockedClock;

  return withReadyState;
}

function selectRoute(snapshot, options = {}) {
  const override = options.route ?? options.routeOverride ?? 'auto';
  const prThreshold = Number(options.prThreshold ?? 5);
  const issueThreshold = Number(options.issueThreshold ?? 5);
  const openPrCount =
    snapshot.openPrCount ?? (snapshot.openPullRequests ?? []).length;
  const openIssueCount =
    snapshot.openIssueCount ?? (snapshot.openIssues ?? []).length;

  if (override && override !== 'auto') return override;
  if (openPrCount > prThreshold) return 'prs';
  if (openIssueCount > issueThreshold) return 'issues';
  return 'low-load';
}

function noActionReason(pr, decision, state, now, options = {}) {
  if (decision?.reason) return decision.reason;
  if (!isOpenPr(pr)) return 'PR is closed or already merged.';
  if (pr.isDraft) return 'PR is draft.';
  if (activeRun(pr, 'rebasePr')) return 'A rebase run is already active.';
  if (activeRun(pr, 'fixReview')) return 'A fix-review run is already active.';
  if (activeRun(pr, 'fixPr') || activeRun(pr, 'autoFixCi')) {
    return 'A fix run is already active.';
  }
  if (checksFailed(pr) && cooldownActive(state, 'fix', now)) {
    return 'Checks are failed, but /fix is inside cooldown.';
  }
  if (hasReviewBlocker(pr) && cooldownActive(state, 'fix-review', now)) {
    return 'Review blockers exist, but /fix-review is inside cooldown.';
  }
  if (
    staleCodeReviewNeedsRebase(pr, now) &&
    cooldownActive(state, 'rebase', now)
  ) {
    return 'Stale Code Review needs rebase, but /rebase is inside cooldown.';
  }
  if (
    isManualOnly(pr) &&
    state.mergePolicyRefusal &&
    state.mergePolicyRefusal ===
      mergePolicyFingerprint(
        pr,
        options.mergePolicyRevision,
        alignmentModeOf(options),
      )
  ) {
    return 'Unchanged manual-only PR previously refused by the base branch policy; no paid review.';
  }
  if (isReady(pr) && isManualOnly(pr)) {
    if (
      state.alignmentVetoExpiresAt &&
      hoursBetween(now, state.alignmentVetoExpiresAt) > 0
    ) {
      return 'Alignment review approved the merge; the veto window is still open.';
    }
    if (state.alignmentEscalatedAt) {
      return 'Alignment review escalated this PR to a human; waiting.';
    }
    if (state.directMergeReview === 'request_fixes') {
      return 'Alignment fix round dispatched; waiting for fix-review.';
    }
    return 'PR is ready but manual-only direct merge is not eligible yet.';
  }
  if (isReady(pr))
    return 'PR is ready but finalizer/direct-merge conditions did not match.';
  if (withReviewOrCheckPending(pr))
    return 'PR is waiting for checks or review signals.';
  return 'No project-manager action matched this PR state.';
}

function withReviewOrCheckPending(pr) {
  return (
    checkStatus(pr).status === 'pending' ||
    checkStatus(pr).status === 'unknown' ||
    !reviewSignalsPassed(pr)
  );
}

function flattenAction(action) {
  if (!action) return [];
  if (action.type === 'compound') return action.actions.flatMap(flattenAction);
  if (action.statePatch) return [action, action.statePatch];
  return [action];
}

function planPrRoute(snapshot, options = {}) {
  const now = options.now ?? snapshot.now ?? DEFAULT_NOW;
  const prs = selectPrInspectionCandidates(
    snapshot.openPullRequests,
    options.prLimit,
  );
  const decisions = [];
  const actions = [];

  const workflowRuns = snapshot.workflowRuns ?? snapshot.activeRuns ?? [];
  for (const pr of prs) {
    const decision = decidePrAction(pr, { ...options, now, workflowRuns });
    const state = normalizeState(pr);
    decisions.push({
      pr: pr.number,
      action: decision?.actionKey ?? decision?.type ?? 'none',
      reason: noActionReason(pr, decision, state, now, options),
    });
    actions.push(...flattenAction(decision));
  }

  actions.push(...duplicateAutomationPrActions(prs, now));

  return {
    route: 'prs',
    decisions,
    actions,
    summary: buildPrRouteSummary(snapshot, prs, decisions, actions),
  };
}

function issueHasLinkedPr(issue) {
  const text = `${issue.body ?? ''}\n${(issue.comments ?? [])
    .map((comment) => comment.body ?? '')
    .join('\n')}`;
  return /pull\/\d+|Fixes #\d+|PR:\s*#\d+/i.test(text);
}

const MAX_ISSUE_FIX_ATTEMPTS = 3;
const ISSUE_FIX_COOLDOWN_HOURS = 6;

function issueFixAttemptComments(issue) {
  return (issue.comments ?? []).filter((comment) =>
    String(comment.body ?? '').includes('/fix'),
  );
}

function safeIssueForFix(issue, options = {}) {
  const labels = normalizeLabels(issue.labels);
  const terminal = [
    'fixed',
    'duplicate',
    'canceled',
    'keep-open',
    'in-progress',
    'needs-review',
  ];
  if (terminal.some((label) => labels.includes(label))) return false;
  // Umbrella/tracking issues are progressed by the sub-issue spin-off
  // pipeline (umbrella-sub-issues.cjs), not by direct /fix.
  if (isTrackingIssue(issue)) return false;
  if (issue.pull_request) return false;
  if (issueHasLinkedPr(issue)) return false;
  if (issue.activeFixRun || issue.activeFixBranch) return false;
  const attempts = issueFixAttemptComments(issue);
  const maxAttempts = Number(
    options.maxIssueFixAttempts ?? MAX_ISSUE_FIX_ATTEMPTS,
  );
  if (attempts.length >= maxAttempts) return false;
  const cooldownHours = Number(
    options.issueFixCooldownHours ?? ISSUE_FIX_COOLDOWN_HOURS,
  );
  const now = options.now ?? DEFAULT_NOW;
  return !attempts.some((comment) => {
    const createdAt = comment.createdAt ?? comment.created_at ?? '';
    // Comments without a parseable timestamp count as recent so a retry
    // never fires on unknown-age attempts.
    if (!parseDate(createdAt)) return true;
    return hoursBetween(createdAt, now) < cooldownHours;
  });
}

function planIssueRoute(snapshot, options = {}) {
  const now = options.now ?? snapshot.now ?? DEFAULT_NOW;
  const issues = sortNewest(snapshot.openIssues)
    .filter((issue) => safeIssueForFix(issue, { ...options, now }))
    .slice(0, Number(options.issueLimit ?? 10));
  return {
    route: 'issues',
    decisions: issues.map((issue) => ({ issue: issue.number, action: 'fix' })),
    actions: issues.map((issue) => ({
      type: 'comment',
      target: 'issue',
      number: issue.number,
      body: '/fix',
      actionKey: 'issue-fix',
    })),
    summary: {
      issuesInspected: sortNewest(snapshot.openIssues).length,
      issuesSelected: issues.length,
      actionsPlanned: issues.length,
    },
  };
}

function isWorkflowActive(snapshot, workflow) {
  return (snapshot.activeRuns ?? []).some(
    (run) =>
      workflowMatches(run, workflow) &&
      ['queued', 'in_progress', 'pending', 'waiting', 'requested'].includes(
        String(run.status ?? '').toLowerCase(),
      ),
  );
}

function matchingWorkflowRuns(snapshot, workflow) {
  return (snapshot.workflowRuns ?? snapshot.activeRuns ?? []).filter((run) =>
    workflowMatches(run, workflow),
  );
}

function latestWorkflowRunAt(snapshot, workflow) {
  const direct =
    snapshot.workflowLastDispatches?.[workflow] ??
    snapshot.workflowLastRuns?.[workflow] ??
    snapshot.workflowLastRunAt?.[workflow];
  if (direct) return direct;

  const latest = sortNewest(matchingWorkflowRuns(snapshot, workflow))[0];
  return latest?.updatedAt ?? latest?.createdAt ?? latest?.startedAt ?? '';
}

function cooldownCompleteAt(entry, snapshot) {
  const lastRunAt = latestWorkflowRunAt(snapshot, entry.workflow);
  const lastRunDate = parseDate(lastRunAt);
  if (!lastRunDate) return 0;
  return (
    lastRunDate.getTime() + Number(entry.cooldownHours ?? 0) * 60 * 60 * 1000
  );
}

function hasPendingDuplicate(snapshot, entry) {
  const titlePrefix = entry.dedupe?.titlePrefix;
  if (!titlePrefix) return false;
  return (snapshot.openPullRequests ?? []).some((pr) =>
    String(pr.title ?? '').startsWith(titlePrefix),
  );
}

function lowLoadEligibleEntries(snapshot) {
  return PR_PRODUCER_REGISTRY.filter((entry) => {
    if (!['proactive', 'conditional-proactive'].includes(entry.category)) {
      return false;
    }
    if (entry.workflow === 'gsd-planning.yml' && !snapshot.phaseCandidate) {
      return false;
    }
    if (isWorkflowActive(snapshot, entry.workflow)) return false;
    if (hasPendingDuplicate(snapshot, entry)) return false;
    return true;
  }).sort((left, right) => {
    const leftReadyAt = cooldownCompleteAt(left, snapshot);
    const rightReadyAt = cooldownCompleteAt(right, snapshot);
    if (leftReadyAt !== rightReadyAt) return leftReadyAt - rightReadyAt;
    return (
      PR_PRODUCER_REGISTRY.indexOf(left) - PR_PRODUCER_REGISTRY.indexOf(right)
    );
  });
}

function scheduleHealth(snapshot, workflow) {
  const runs = sortNewest(matchingWorkflowRuns(snapshot, workflow));
  if (runs.length < 2) {
    return { workflow, observedRuns: runs.length, latestGapHours: null };
  }
  const latestAt = runs[0].createdAt ?? runs[0].updatedAt;
  const previousAt = runs[1].createdAt ?? runs[1].updatedAt;
  const gap = hoursBetween(previousAt, latestAt);
  return {
    workflow,
    observedRuns: runs.length,
    latestGapHours: Number.isFinite(gap) ? Number(gap.toFixed(2)) : null,
  };
}

function buildPrRouteSummary(snapshot, prs, decisions, actions) {
  const nextLowLoad = lowLoadEligibleEntries(snapshot)[0];
  const activeRepairRuns = Object.fromEntries(
    REPAIR_WORKFLOWS.map((entry) => [
      entry.workflow,
      matchingWorkflowRuns(snapshot, entry.workflow).filter(isActiveRun).length,
    ]).filter(([, count]) => count > 0),
  );
  const unknownCheckStatus = prs.filter(
    (pr) => checkStatus(pr).status === 'unknown',
  ).length;
  const checksFailedLabelFallbacks = prs.filter((pr) => {
    const status = checkStatus(pr);
    return status.status === 'failed' && status.source === 'flow-label';
  }).length;

  return {
    prsInspected: prs.length,
    actionsPlanned: actions.length,
    activeRunSkips: decisions.filter((decision) =>
      String(decision.reason ?? '').includes('already active'),
    ).length,
    priorFailedRepairs: decisions.filter(
      (decision) => decision.action === 'claude-escalation',
    ).length,
    escalationsPlanned: actions.filter(
      (action) => action.actionKey === 'claude-escalation',
    ).length,
    readyPrs: prs.filter(isReady).length,
    finalizerDispatches: actions.filter(
      (action) => action.actionKey === 'finalizer',
    ).length,
    directMergeReviews: actions.filter(
      (action) => action.type === 'direct-merge-review-required',
    ).length,
    manualOnlyReady: prs.filter((pr) => isReady(pr) && isManualOnly(pr)).length,
    manualOnlyNotReady: prs.filter((pr) => !isReady(pr) && isManualOnly(pr))
      .length,
    unknownCheckStatus,
    checksFailedLabelFallbacks,
    activeRepairRuns,
    nextLowLoadWorkflowIfPressureDrops: nextLowLoad?.workflow ?? '',
  };
}

function planLowLoadRoute(snapshot) {
  const eligible = lowLoadEligibleEntries(snapshot);
  const entry = eligible[0];
  if (!entry) {
    return {
      route: 'low-load',
      decisions: [],
      actions: [],
      summary: { eligibleWorkflows: 0, actionsPlanned: 0 },
    };
  }

  const inputs = { ...(entry.inputs ?? {}) };
  if (entry.workflow === 'gsd-planning.yml') {
    inputs.phase = snapshot.phaseCandidate;
    inputs.dry_run = 'false';
  }

  return {
    route: 'low-load',
    decisions: [{ workflow: entry.workflow, action: 'dispatch' }],
    actions: [
      {
        type: 'dispatch-workflow',
        workflow: entry.workflow,
        ref: entry.dispatchRef ?? 'main',
        inputs,
        actionKey: 'low-load-dispatch',
      },
    ],
    summary: {
      eligibleWorkflows: eligible.length,
      selectedWorkflow: entry.workflow,
      actionsPlanned: 1,
    },
  };
}

function buildPlanSummary(snapshot, route, routePlan) {
  const workflowGaps = scheduleHealth(snapshot, 'project-manager.yml');
  return {
    route,
    openPrCount:
      snapshot.openPrCount ?? (snapshot.openPullRequests ?? []).length,
    openIssueCount:
      snapshot.openIssueCount ?? (snapshot.openIssues ?? []).length,
    actionsPlanned: (routePlan.actions ?? []).length,
    ...(routePlan.summary ?? {}),
    projectManagerSchedule: workflowGaps,
  };
}

function buildPlan(snapshot, options = {}) {
  const hydrated = hydrateSnapshot(snapshot);
  const route = selectRoute(hydrated, options);
  const routePlan =
    route === 'prs'
      ? planPrRoute(hydrated, options)
      : route === 'issues'
        ? planIssueRoute(hydrated, options)
        : planLowLoadRoute(hydrated, options);

  return {
    route,
    generatedAt: options.now ?? hydrated.now ?? new Date().toISOString(),
    openPrCount:
      hydrated.openPrCount ?? (hydrated.openPullRequests ?? []).length,
    openIssueCount:
      hydrated.openIssueCount ?? (hydrated.openIssues ?? []).length,
    ...routePlan,
    summary: buildPlanSummary(hydrated, route, routePlan),
  };
}

function detectPrProducingWorkflows(workflowsDir) {
  const detected = [];
  const files = fs
    .readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'));

  for (const file of files) {
    const text = fs.readFileSync(path.join(workflowsDir, file), 'utf8');
    const signals = [];
    if (text.includes('./.github/actions/upsert-pull-request')) {
      signals.push('upsert-pull-request');
    }
    if (text.includes('./.github/actions/prepare-automation-branch')) {
      signals.push('prepare-automation-branch');
    }
    if (text.includes('./.github/workflows/_auto-fix-ci.yml')) {
      signals.push('_auto-fix-ci');
    }
    if (signals.length > 0) {
      detected.push({ workflow: file, signals });
    }
  }

  return detected;
}

function registryCoverage(detected) {
  const known = new Set(PR_PRODUCER_REGISTRY.map((entry) => entry.workflow));
  const excluded = new Set(
    INTENTIONAL_PR_PRODUCER_EXCLUSIONS.map((entry) => entry.workflow),
  );
  return detected.filter(
    (entry) => !known.has(entry.workflow) && !excluded.has(entry.workflow),
  );
}

function gh(args, options = {}) {
  if (options.dryRun) {
    console.log(`[dry-run] gh ${args.join(' ')}`);
    return '';
  }
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
    // Node's 1 MiB default silently kills `gh pr view --json comments,...`
    // on comment-heavy automation PRs; the enrichment fallback then loses
    // sticky state and check evidence for the whole run.
    maxBuffer: 32 * 1024 * 1024,
  });
}

const GH_MAX_RETRIES = 3;
const GH_RETRY_BASE_MS = 1000;

// Transient failures worth retrying on gh calls: gh's literal "HTTP 5xx"
// response plus the network-level errors Go's net/http emits on a CI `gh api`
// call (TCP reset, dial/TLS timeout, context deadline, truncated body). Must
// mirror lib/sticky-comment.cjs TRANSIENT_PATTERNS so both retry paths survive
// the same runner-to-GitHub connectivity blips, not just 5xx responses.
const GH_TRANSIENT_PATTERNS = [
  /HTTP 5\d{2}/i,
  /connection reset/i,
  /connection refused/i,
  /dial tcp/i,
  /i\/o timeout/i,
  /tls handshake timeout/i,
  /context deadline exceeded/i,
  /unexpected eof/i,
];

function ghJson(args, fallback = null) {
  for (let attempt = 0; ; attempt++) {
    try {
      return JSON.parse(gh(args));
    } catch (error) {
      const stderr = String(error?.stderr ?? '').trim();
      // Retry transient GitHub API errors (5xx + network blips) so a single
      // transient failure does not crash the entire project-manager plan step.
      if (
        GH_TRANSIENT_PATTERNS.some((re) => re.test(stderr)) &&
        attempt < GH_MAX_RETRIES - 1
      ) {
        const delay = GH_RETRY_BASE_MS * 2 ** attempt;
        console.warn(
          `project-manager: transient HTTP error on attempt ${attempt + 1}/${GH_MAX_RETRIES}, retrying in ${delay}ms: ${stderr.split('\n')[0]}`,
        );
        execFileSync('sleep', [String(delay / 1000)], { stdio: 'ignore' });
        continue;
      }
      // gh exits non-zero for some data-bearing states (e.g. `gh pr checks`
      // with failing checks) while still printing the JSON payload.
      const stdout = String(error?.stdout ?? '').trim();
      if (stdout) {
        try {
          return JSON.parse(stdout);
        } catch {
          // fall through to the fallback path below
        }
      }
      if (fallback !== null) {
        console.warn(
          `ghJson fallback for "gh ${args.slice(0, 3).join(' ')} ...": ${
            String(error?.stderr ?? error?.message ?? error)
              .trim()
              .split('\n')[0]
          }`,
        );
        return fallback;
      }
      throw error;
    }
  }
}

function valueFromLine(lines, prefix) {
  const line = lines.find((item) => item.trimStart().startsWith(prefix));
  if (!line) return '';
  return line.slice(line.indexOf(prefix) + prefix.length).trim();
}

function parseStateComment(body) {
  const text = String(body ?? '');
  if (!text.includes(STATE_MARKER)) return null;
  const lines = text.split(/\r?\n/);
  return {
    headSha: valueFromLine(lines, '- Head SHA:'),
    mergePolicyRefusal: valueFromLine(lines, '- Merge policy refusal:'),
    readySince: valueFromLine(lines, '- Ready since:'),
    lastAction: valueFromLine(lines, '- Last action:'),
    lastActionAt: valueFromLine(lines, '- Last action at:'),
    directMergeReview:
      valueFromLine(lines, '- Direct merge review:') || 'not-run',
    directMergeReviewAt: valueFromLine(lines, '- Direct merge review at:'),
    workflowIssueNumber: valueFromLine(lines, '- Workflow issue:'),
    workflowIssueUrl: valueFromLine(lines, '- Workflow issue URL:'),
    blockedSince: valueFromLine(lines, '- Blocked since:'),
    blockedEscalatedAt: valueFromLine(lines, '- Blocked escalated at:'),
    depsReviewRedispatchedAt: valueFromLine(
      lines,
      '- Deps review redispatched at:',
    ),
    duplicateFlaggedAt: valueFromLine(lines, '- Duplicate flagged at:'),
    alignmentFixRounds: toNumber(
      valueFromLine(lines, '- Alignment fix rounds:'),
      0,
    ),
    alignmentVetoExpiresAt: valueFromLine(
      lines,
      '- Alignment veto expires at:',
    ),
    alignmentEscalatedAt: valueFromLine(lines, '- Alignment escalated at:'),
    fixReviewRounds: toNumber(valueFromLine(lines, '- Fix review rounds:'), 0),
    fixReviewEscalatedAt: valueFromLine(lines, '- Fix review escalated at:'),
    draftEscalatedAt: valueFromLine(lines, '- Draft escalated at:'),
    cooldowns: {
      rebase: valueFromLine(lines, '- rebase:'),
      fix: valueFromLine(lines, '- fix:'),
      'fix-review': valueFromLine(lines, '- fix-review:'),
      finalizer: valueFromLine(lines, '- finalizer:'),
      'direct-merge': valueFromLine(lines, '- direct-merge:'),
      'claude-escalation': valueFromLine(lines, '- claude-escalation:'),
    },
  };
}

function isTrustedStateComment(
  comment,
  trustedAuthors = TRUSTED_STATE_AUTHORS,
) {
  const login = comment?.user?.login ?? comment?.author?.login ?? '';
  return trustedAuthors.includes(normalizeLogin(login));
}

function latestProjectManagerState(comments) {
  const stateComments = sortNewest(comments ?? []).filter(
    (comment) =>
      String(comment.body ?? '').includes(STATE_MARKER) &&
      isTrustedStateComment(comment),
  );
  return parseStateComment(stateComments[0]?.body);
}

function stripInlineMarkdown(value) {
  return String(value ?? '')
    .replace(/[`*_]/g, '')
    .trim();
}

function cleanSummaryValue(value) {
  const cleaned = stripInlineMarkdown(value);
  return cleaned === '_n/a_' ? '' : cleaned;
}

function extractCommentUpdatedAt(body, comment) {
  return (
    String(body ?? '').match(/<!--\s*updated:\s*([^>]+?)\s*-->/)?.[1] ??
    comment?.updatedAt ??
    comment?.updated_at ??
    comment?.createdAt ??
    comment?.created_at ??
    ''
  );
}

function extractRunId(value) {
  return String(value ?? '').match(/\/actions\/runs\/(\d+)/)?.[1] ?? '';
}

function summaryHeading(body) {
  return (
    String(body ?? '')
      .split(/\r?\n/)
      .find((line) => line.startsWith('## ')) ?? ''
  ).trim();
}

function summaryBase(comment, marker) {
  const body = String(comment?.body ?? '');
  if (!body.includes(marker)) return null;
  const lines = body.split(/\r?\n/);
  const runUrl = cleanSummaryValue(valueFromLine(lines, '- Run:'));
  return {
    body,
    databaseId: extractRunId(runUrl),
    headSha: cleanSummaryValue(
      valueFromLine(lines, '- Head SHA:') ||
        valueFromLine(lines, '- Old head:'),
    ),
    runUrl,
    url: runUrl,
    updatedAt: extractCommentUpdatedAt(body, comment),
    heading: summaryHeading(body),
    source: 'summary',
  };
}

function withSummaryFingerprint(summary, workflow) {
  return {
    ...summary,
    workflow,
    fingerprint: failureFingerprint({
      workflow,
      headSha: summary.headSha,
      databaseId: summary.databaseId,
      url: summary.url,
      outcome: summary.outcome,
      failureSummary: summary.failureSummary,
    }),
  };
}

function parseRebaseSummaryComment(comment) {
  const base = summaryBase(comment, REBASE_SUMMARY_MARKER);
  if (!base) return null;
  const heading = base.heading;
  const body = base.body;
  let outcome = 'unknown';
  let conclusion = '';
  let status = 'completed';
  let noop = false;
  let active = false;

  if (heading.includes('Rebase complete')) {
    noop = body.includes('Pushed: no (no changes after rebase)');
    outcome = noop ? 'noop' : 'success';
    conclusion = 'success';
  } else if (heading.includes('Validation failed')) {
    outcome = 'validation_failed_not_pushed';
    conclusion = 'failure';
  } else if (heading.includes('Push rejected')) {
    outcome = 'push_rejected';
    conclusion = 'failure';
  } else if (heading.includes('Rebase ancestry check failed')) {
    outcome = 'ancestry_failed';
    conclusion = 'failure';
  } else if (heading.includes('Rebase failed')) {
    outcome = 'failed';
    conclusion = 'failure';
  } else if (heading.includes('Rebase cancelled')) {
    outcome = 'cancelled';
    conclusion = 'cancelled';
  } else if (heading.includes('Rebase skipped')) {
    outcome = 'skipped';
    conclusion = 'skipped';
  } else if (
    heading.includes('Rebase started') ||
    heading.includes('Resolving rebase conflicts')
  ) {
    outcome = 'active';
    status = 'in_progress';
    active = true;
  }

  return withSummaryFingerprint(
    {
      ...base,
      outcome,
      conclusion,
      status,
      noop,
      active,
      failureSummary: heading.replace(/^##\s*/, '').trim() || outcome,
    },
    'rebase-pr.yml',
  );
}

function parseFixReviewSummaryComment(comment) {
  const base = summaryBase(comment, FIX_REVIEW_SUMMARY_MARKER);
  if (!base) return null;
  const heading = base.heading;
  let outcome = 'unknown';
  let conclusion = '';
  let status = 'completed';
  let noop = false;
  let active = false;

  if (heading.includes('Review fixes applied')) {
    outcome = 'success';
    conclusion = 'success';
  } else if (heading.includes('No changes needed')) {
    outcome = 'noop';
    conclusion = 'success';
    noop = true;
  } else if (heading.includes('Validation failed')) {
    outcome = 'validation_failed_not_pushed';
    conclusion = 'failure';
  } else if (heading.includes('Push rejected')) {
    outcome = 'push_rejected';
    conclusion = 'failure';
  } else if (heading.includes('Review fix failed')) {
    outcome = 'failed';
    conclusion = 'failure';
  } else if (heading.includes('Review fix cancelled')) {
    outcome = 'cancelled';
    conclusion = 'cancelled';
  } else if (heading.includes('Review fix skipped')) {
    outcome = 'skipped';
    conclusion = 'skipped';
  } else if (
    heading.includes('Review fix started') ||
    heading.includes('Applying review fixes')
  ) {
    outcome = 'active';
    status = 'in_progress';
    active = true;
  }

  return withSummaryFingerprint(
    {
      ...base,
      outcome,
      conclusion,
      status,
      noop,
      active,
      failureSummary: heading.replace(/^##\s*/, '').trim() || outcome,
    },
    'fix-review.yml',
  );
}

function headMatches(summaryHead, prHead) {
  const left = String(summaryHead ?? '').toLowerCase();
  const right = String(prHead ?? '').toLowerCase();
  if (!left || !right) return true;
  return left.startsWith(right) || right.startsWith(left);
}

function latestSummary(comments, parser, pr) {
  const headSha = pr.headRefOid ?? pr.headSha ?? '';
  return sortNewest(
    (comments ?? [])
      .map(parser)
      .filter(Boolean)
      .filter((summary) => headMatches(summary.headSha, headSha)),
  )[0];
}

function isActiveRun(run) {
  return ACTIVE_RUN_STATUSES.has(normalizeConclusion(run?.status));
}

function workflowMatches(run, workflow) {
  const expected = normalizeWorkflowIdentity(workflow);
  return [run.workflow, run.workflowName, run.name, run.path].some(
    (value) => normalizeWorkflowIdentity(value) === expected,
  );
}

function normalizeWorkflowIdentity(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const file = raw.split('/').pop().toLowerCase();
  if (file.endsWith('.yml') || file.endsWith('.yaml')) return file;
  return WORKFLOW_NAME_ALIASES.get(file) ?? file;
}

function runMatchesSummary(run, summary) {
  if (!summary) return false;
  const runId = String(run.databaseId ?? run.id ?? '');
  return (
    Boolean(
      runId && summary.databaseId && runId === String(summary.databaseId),
    ) || Boolean(run.url && summary.url && run.url === summary.url)
  );
}

function runHasPrEvidence(run, pr, summary) {
  if (runMatchesSummary(run, summary)) return true;
  const prNumber = String(pr.number ?? '');
  const title = String(pr.title ?? '').toLowerCase();
  const text = [
    run.displayTitle,
    run.headBranch,
    run.headSha,
    run.url,
    run.name,
    run.workflowName,
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();

  if (
    prNumber &&
    (text.includes(`#${prNumber}`) || text.includes(`/${prNumber}`))
  ) {
    return true;
  }
  if (title && text.includes(title)) return true;
  if (run.headBranch && run.headBranch === pr.headRefName) return true;
  if (run.headSha && run.headSha === (pr.headRefOid ?? pr.headSha)) return true;
  return false;
}

function normalizeWorkflowRun(run, workflow) {
  return {
    databaseId: run.databaseId ?? run.id,
    id: run.id ?? run.databaseId,
    workflow,
    name: run.name,
    workflowName: run.workflowName,
    displayTitle: run.displayTitle,
    event: run.event,
    headBranch: run.headBranch,
    headSha: run.headSha,
    status: normalizeConclusion(run.status),
    conclusion: normalizeConclusion(run.conclusion),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt ?? run.createdAt,
    url: run.url,
    active: isActiveRun(run),
  };
}

function mergeRepairBucket(existing, workflow, runCandidates, summary) {
  const candidates = [];
  if (existing?.latest) candidates.push(existing.latest);
  for (const run of runCandidates)
    candidates.push(normalizeWorkflowRun(run, workflow));
  if (summary) candidates.push(summary);

  const latest = chooseRepairLatest(candidates, summary, existing?.latest);
  const cancellationFingerprints = new Set(
    candidates
      .filter((item) => normalizeConclusion(item.conclusion) === 'cancelled')
      .map((item) => failureFingerprint({ ...item, workflow })),
  );

  return {
    ...(existing ?? {}),
    active:
      Boolean(existing?.active) ||
      candidates.some((item) => item.active || isActiveRun(item)),
    latest,
    cancelledCount: Math.max(
      Number(existing?.cancelledCount ?? 0),
      cancellationFingerprints.size,
    ),
  };
}

function chooseRepairLatest(candidates, summary, existingLatest) {
  const newest = sortNewest(candidates)[0] ?? existingLatest ?? null;
  if (!summary) return newest;
  if (summary.active) return newest;
  if (!newest) return summary;
  if (runMatchesSummary(newest, summary)) return summary;

  const newestUpdatedAt = parseDate(
    newest.updatedAt ?? newest.createdAt ?? newest.startedAt,
  );
  const summaryUpdatedAt = parseDate(summary.updatedAt ?? summary.createdAt);
  const newer = Boolean(
    newestUpdatedAt && summaryUpdatedAt && newestUpdatedAt > summaryUpdatedAt,
  );
  // A newer different live run may supersede a sticky summary only when it
  // represents a successful repair. A newer cancelled/skipped/neutral/failing
  // run carries no repair outcome, so letting it override the summary would
  // mask an unresolved hard failure and suppress @claude escalation.
  if (newer && normalizeConclusion(newest.conclusion) === 'success') {
    return newest;
  }

  return summary;
}

function attachRepairRunsToPullRequest(pr, workflowRuns = []) {
  const comments = pr.comments ?? [];
  const summaries = {
    rebase: latestSummary(comments, parseRebaseSummaryComment, pr),
    fixReview: latestSummary(comments, parseFixReviewSummaryComment, pr),
  };
  const runs = { ...(pr.runs ?? {}) };
  for (const entry of REPAIR_WORKFLOWS) {
    const summary = summaries[entry.summary];
    const matchingRuns = (workflowRuns ?? []).filter(
      (run) =>
        workflowMatches(run, entry.workflow) &&
        runHasPrEvidence(run, pr, summary),
    );
    runs[entry.key] = mergeRepairBucket(
      runs[entry.key],
      entry.workflow,
      matchingRuns,
      summary,
    );
  }
  return {
    ...pr,
    runs,
    rebase: summaries.rebase
      ? { ...(pr.rebase ?? {}), latest: summaries.rebase }
      : pr.rebase,
    fixReview: summaries.fixReview
      ? { ...(pr.fixReview ?? {}), latest: summaries.fixReview }
      : pr.fixReview,
  };
}

function hydrateSnapshot(snapshot) {
  const workflowRuns = snapshot.workflowRuns ?? snapshot.activeRuns ?? [];
  return {
    ...snapshot,
    openPullRequests: (snapshot.openPullRequests ?? []).map((pr) =>
      attachRepairRunsToPullRequest(pr, workflowRuns),
    ),
  };
}

function latestCommitDate(commits) {
  const latest = [...(commits ?? [])].pop();
  return (
    latest?.committedDate ??
    latest?.commit?.committedDate ??
    latest?.commit?.committer?.date ??
    latest?.commit?.author?.date ??
    ''
  );
}

let cachedPrFlowRequiredChecks;
function prFlowRequiredChecks() {
  if (cachedPrFlowRequiredChecks !== undefined) {
    return cachedPrFlowRequiredChecks;
  }
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', '..', 'pr-flow.json'), 'utf8'),
    );
    cachedPrFlowRequiredChecks = config.checks?.required ?? null;
  } catch {
    cachedPrFlowRequiredChecks = null;
  }
  return cachedPrFlowRequiredChecks;
}

function fetchPrChecks(pr) {
  return ghJson(
    ['pr', 'checks', String(pr.number), '--json', 'name,state,bucket,workflow'],
    [],
  );
}

// Primary check-status source: the same `gh pr checks` + required-check list
// the orchestrator gates on. The statusCheckRollup path below proved fragile
// (an oversized or failed `gh pr view` silently degrades every PR to
// status "unknown", which blocks readiness everywhere).
function deriveCheckStatusFromPrChecks(
  pr,
  { fetchChecks = fetchPrChecks, required = prFlowRequiredChecks() } = {},
) {
  if (!required || required.length === 0) return { status: 'unknown' };
  const checks = fetchChecks(pr);
  if (!Array.isArray(checks) || checks.length === 0) {
    return { status: 'unknown' };
  }
  return { ...requiredCheckStatusOf(checks, required), source: 'pr-checks' };
}

function firstKnownCheckStatus(...candidates) {
  for (const candidate of candidates) {
    if (candidate && candidate.status && candidate.status !== 'unknown') {
      return candidate;
    }
  }
  return { status: 'unknown' };
}

function enrichPullRequest(pr) {
  const details = ghJson(
    [
      'pr',
      'view',
      String(pr.number),
      '--json',
      [
        'number',
        'title',
        'url',
        'state',
        'mergedAt',
        'isDraft',
        'isCrossRepository',
        'headRefName',
        'headRefOid',
        'baseRefName',
        'labels',
        'mergeable',
        'mergeStateStatus',
        'autoMergeRequest',
        'updatedAt',
        'createdAt',
        'comments',
        'reviews',
        'commits',
        'files',
        'statusCheckRollup',
      ].join(','),
    ],
    pr,
  );
  const comments = details.comments ?? pr.comments ?? [];
  const labels = details.labels ?? pr.labels ?? [];
  return {
    ...pr,
    ...details,
    labels,
    comments,
    files: details.files ?? pr.files ?? [],
    needsReviewLabelEvents:
      pr.needsReviewLabelEvents ??
      fetchNeedsReviewLabelEvents({ ...pr, labels }),
    reviews: details.reviews ?? pr.reviews ?? [],
    headCommittedAt:
      latestCommitDate(details.commits) ??
      pr.headCommittedAt ??
      details.updatedAt ??
      pr.updatedAt,
    checkStatus:
      pr.checkStatus ??
      details.checkStatus ??
      firstKnownCheckStatus(
        deriveCheckStatusFromPrChecks(pr),
        deriveCheckStatusFromRollup(details.statusCheckRollup),
      ),
    projectManagerState:
      pr.projectManagerState ?? latestProjectManagerState(comments),
  };
}

function fetchNeedsReviewLabelEvents(pr) {
  if (!normalizeLabels(pr.labels).includes('needs-review')) return [];
  // --slurp keeps multi-page output parseable; any failure returns [] and an
  // empty event list keeps needs-review blocking (the safe default).
  const pages = ghJson(
    [
      'api',
      `repos/{owner}/{repo}/issues/${pr.number}/events`,
      '--paginate',
      '--slurp',
    ],
    [],
  );
  const events = Array.isArray(pages) ? pages.flat() : [];
  return events
    .filter(
      (event) =>
        event?.event === 'labeled' && event?.label?.name === 'needs-review',
    )
    .map((event) => ({
      createdAt: event.created_at,
      actor: event.actor?.login ?? '',
    }));
}

function enrichIssue(issue) {
  const details = ghJson(
    [
      'issue',
      'view',
      String(issue.number),
      '--json',
      'number,title,url,state,labels,updatedAt,createdAt,body,comments',
    ],
    issue,
  );
  return { ...issue, ...details };
}

function workflowFileByName() {
  const workflowsDir = path.resolve(__dirname, '..');
  try {
    return new Map(
      fs
        .readdirSync(workflowsDir)
        .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
        .map((file) => {
          const text = fs.readFileSync(path.join(workflowsDir, file), 'utf8');
          const name = text.match(/^name:\s*['"]?(.+?)['"]?\s*$/m)?.[1];
          return name ? [name, file] : null;
        })
        .filter(Boolean),
    );
  } catch {
    return new Map();
  }
}

function workflowRuns() {
  const nameToFile = workflowFileByName();
  const globalRuns = ghJson(
    [
      'run',
      'list',
      '--limit',
      '100',
      '--json',
      'conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,name,status,updatedAt,url,workflowName',
    ],
    [],
  );
  const namedRuns = WORKFLOW_RUN_COLLECTION_WORKFLOWS.flatMap((workflow) =>
    ghJson(
      [
        'run',
        'list',
        '--workflow',
        workflow,
        '--limit',
        '50',
        '--json',
        'conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,name,status,updatedAt,url,workflowName',
      ],
      [],
    ).map((run) => normalizeLiveWorkflowRun(run, nameToFile, workflow)),
  );

  return uniqueWorkflowRuns([
    ...globalRuns.map((run) => normalizeLiveWorkflowRun(run, nameToFile)),
    ...namedRuns,
  ]);
}

function normalizeLiveWorkflowRun(run, nameToFile, workflowOverride = '') {
  return {
    ...run,
    workflow:
      workflowOverride ||
      (nameToFile.get(run.workflowName ?? run.name) ??
        run.workflowName ??
        run.name),
  };
}

function uniqueWorkflowRuns(runs) {
  const byKey = new Map();
  for (const run of runs) {
    const key =
      String(run.databaseId ?? run.id ?? '') ||
      run.url ||
      [
        run.workflow,
        run.workflowName,
        run.name,
        run.displayTitle,
        run.createdAt,
        run.headSha,
      ].join('|');
    if (!byKey.has(key)) {
      byKey.set(key, run);
      continue;
    }
    byKey.set(key, { ...byKey.get(key), ...run });
  }
  return [...byKey.values()];
}

function collectSnapshot(options = {}) {
  const prLimit = Number(options.prLimit ?? 10);
  const issueLimit = Number(options.issueLimit ?? 10);
  const prs = ghJson([
    'pr',
    'list',
    '--state',
    'open',
    '--limit',
    '100',
    '--json',
    'number,title,url,state,mergedAt,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName,labels,mergeable,mergeStateStatus,autoMergeRequest,updatedAt,createdAt',
  ]);
  const issues = ghJson([
    'issue',
    'list',
    '--state',
    'open',
    '--limit',
    '100',
    '--json',
    'number,title,url,state,labels,updatedAt,createdAt,body',
  ]).filter((issue) => !issue.pull_request);
  const latestPrs = selectPrInspectionCandidates(prs, prLimit).map(
    enrichPullRequest,
  );
  const latestIssues = sortNewest(issues).slice(0, issueLimit).map(enrichIssue);
  const runs = workflowRuns();

  return {
    now: new Date().toISOString(),
    openPrCount: prs.length,
    openIssueCount: issues.length,
    openPullRequests: latestPrs,
    openIssues: latestIssues,
    activeRuns: runs.filter((run) =>
      ACTIVE_RUN_STATUSES.has(String(run.status ?? '').toLowerCase()),
    ),
    workflowRuns: runs,
  };
}

function renderStateBody(state) {
  const cooldowns = state.cooldowns ?? {};
  return [
    STATE_MARKER,
    '## Project Manager State',
    '',
    `- Head SHA: ${state.headSha ?? ''}`,
    `- Ready since: ${state.readySince ?? ''}`,
    `- Last action: ${state.lastAction ?? ''}`,
    `- Last action at: ${state.lastActionAt ?? ''}`,
    `- Direct merge review: ${state.directMergeReview ?? 'not-run'}`,
    `- Direct merge review at: ${state.directMergeReviewAt ?? ''}`,
    ...(state.mergePolicyRefusal
      ? [`- Merge policy refusal: ${state.mergePolicyRefusal}`]
      : []),
    `- Workflow issue: ${state.workflowIssueNumber ?? ''}`,
    `- Workflow issue URL: ${state.workflowIssueUrl ?? ''}`,
    `- Blocked since: ${state.blockedSince ?? ''}`,
    `- Blocked escalated at: ${state.blockedEscalatedAt ?? ''}`,
    `- Deps review redispatched at: ${state.depsReviewRedispatchedAt ?? ''}`,
    `- Duplicate flagged at: ${state.duplicateFlaggedAt ?? ''}`,
    `- Alignment fix rounds: ${toNumber(state.alignmentFixRounds, 0)}`,
    `- Alignment veto expires at: ${state.alignmentVetoExpiresAt ?? ''}`,
    `- Alignment escalated at: ${state.alignmentEscalatedAt ?? ''}`,
    `- Fix review rounds: ${toNumber(state.fixReviewRounds, 0)}`,
    `- Fix review escalated at: ${state.fixReviewEscalatedAt ?? ''}`,
    `- Draft escalated at: ${state.draftEscalatedAt ?? ''}`,
    '- Cooldowns:',
    `  - rebase: ${cooldowns.rebase ?? ''}`,
    `  - fix: ${cooldowns.fix ?? ''}`,
    `  - fix-review: ${cooldowns['fix-review'] ?? ''}`,
    `  - finalizer: ${cooldowns.finalizer ?? ''}`,
    `  - direct-merge: ${cooldowns['direct-merge'] ?? ''}`,
    `  - claude-escalation: ${cooldowns['claude-escalation'] ?? ''}`,
  ].join('\n');
}

function resolveIssueNumberByTitle(title, options = {}) {
  if (!title) return null;
  if (options.issueByTitle?.has(title)) return options.issueByTitle.get(title);
  if (options.dryRun) return null;

  const output = gh([
    'issue',
    'list',
    '--state',
    'open',
    '--search',
    `${title} in:title`,
    '--json',
    'number,title',
    '--limit',
    '20',
  ]);
  const issue = JSON.parse(output).find((item) => item.title === title);
  const number = issue?.number ?? null;
  if (number && options.issueByTitle) options.issueByTitle.set(title, number);
  return number;
}

// Newest trusted comment on an issue or PR whose body satisfies `matches`:
// the comment, null when there is none, undefined when the lookup itself
// failed. A failed lookup (false fallback) or a non-array payload (e.g. an API
// error object parsed from stdout on a non-zero exit) must never read as "no
// comment yet"; each caller picks its own failure policy.
function findTrustedComment(repository, number, matches) {
  const commentPages = ghJson(
    [
      'api',
      `repos/${repository}/issues/${number}/comments`,
      '--paginate',
      '--slurp',
    ],
    // ghJson rethrows on a null fallback; false marks a failed lookup instead.
    false,
  );
  if (!Array.isArray(commentPages)) return undefined;
  // A null or primitive entry means a partial payload: treat it as a failed
  // lookup rather than crashing or reading as "no comment yet".
  const comments = commentPages.flat();
  if (
    comments.some(
      (comment) =>
        !comment || typeof comment !== 'object' || Array.isArray(comment),
    )
  ) {
    return undefined;
  }
  return (
    sortNewest(comments).find(
      (comment) =>
        matches(String(comment.body ?? '')) && isTrustedStateComment(comment),
    ) ?? null
  );
}

function patchComment(repository, id, body, options = {}) {
  gh(
    [
      'api',
      '-X',
      'PATCH',
      `repos/${repository}/issues/comments/${id}`,
      '-f',
      `body=${body}`,
    ],
    { dryRun: options.dryRun },
  );
}

function upsertPrStateComment(number, body, options = {}) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (options.dryRun || !repository) {
    gh(['pr', 'comment', String(number), '--body', body], {
      dryRun: options.dryRun,
    });
    return;
  }

  const existing = findTrustedComment(repository, number, (commentBody) =>
    commentBody.includes(STATE_MARKER),
  );
  // A failed lookup must not post a duplicate state comment: skip this upsert
  // instead of crashing the apply phase; the next run retries it.
  if (existing === undefined) {
    console.warn(
      `project-manager: skipping state upsert for PR #${number}; comment lookup returned no pages.`,
    );
    return;
  }

  if (existing?.id) {
    patchComment(repository, existing.id, body, options);
    return;
  }

  gh(['pr', 'comment', String(number), '--body', body]);
}

// One tracker comment per PR and head, refreshed in place on every run that
// hits the same refusal. A lookup failure posts a new comment: a duplicate is
// better than a lost notification. A failed PATCH or POST propagates so the
// refusal is not persisted and the next run retries.
function upsertMergePolicyRefusalComment(
  tracker,
  number,
  headSha,
  body,
  options = {},
) {
  const marker = `<!-- pm-merge-policy-refusal pr=${number} head=${headSha} -->`;
  const fullBody = `${marker}\n${body}`;
  const repository = process.env.GITHUB_REPOSITORY;
  const issue = String(tracker.issue);
  if (options.dryRun || !repository) {
    gh(['issue', 'comment', issue, '--body', fullBody], {
      dryRun: options.dryRun,
    });
    return;
  }

  const existing = findTrustedComment(
    repository,
    tracker.issue,
    (commentBody) => commentBody.split(/\r?\n/, 1)[0] === marker,
  );
  if (Number.isInteger(existing?.id)) {
    patchComment(repository, existing.id, fullBody, options);
    return;
  }
  if (existing) {
    console.warn(
      `project-manager: tracker comment for PR #${number} on #${issue} has no usable id; posting a new comment.`,
    );
  }
  if (existing === undefined) {
    console.warn(
      `project-manager: tracker comment lookup for #${issue} failed; posting a new comment.`,
    );
  }
  gh(['issue', 'comment', issue, '--body', fullBody]);
}

function isHeadMovedMergeError(error) {
  if (error?.status !== 1) return false;
  return String(error.stderr ?? '')
    .split(/\r?\n/)
    .some((line) =>
      /^(?:X\s+)?(?:GraphQL:\s*)?Head branch was modified\b/i.test(line.trim()),
    );
}

function isTerminalMergePolicyRefusal(error, number) {
  if (error?.status !== 1) return false;
  return String(error.stderr ?? '')
    .split(/\r?\n/)
    .some((line) => {
      const match = line
        .trim()
        .match(
          /^(?:X\s+)?Pull request [\w.-]+\/[\w.-]+#(\d+) is not mergeable: the base branch policy prohibits the merge\.$/i,
        );
      return Number(match?.[1]) === number;
    });
}

// Known base-branch policy incidents are recorded on a tracking issue listed
// in policy.json; any other PR keeps the ordinary failure reporting.
function findMergePolicyTracker(
  repository,
  number,
  trackers = MERGE_POLICY_REFUSAL_TRACKERS,
) {
  if (!Array.isArray(trackers)) return null;
  return (
    trackers.find(
      (tracker) =>
        tracker &&
        typeof tracker.repository === 'string' &&
        tracker.repository === repository &&
        Number.isInteger(tracker.pr) &&
        tracker.pr === number &&
        Number.isInteger(tracker.issue) &&
        tracker.issue > 0,
    ) ?? null
  );
}

const REFUSAL_SUPERSEDED_ACTIONS = new Set([
  'direct-merge',
  'alignment-review',
]);

function applyMerge(action, options) {
  const context = action.mergePolicyContext;
  // Pin every merge to the head that was evaluated, so a push that lands
  // between planning and applying is never merged unreviewed.
  const headSha = context?.headSha || action.headSha || '';
  if (!headSha) {
    throw new Error(
      `Project Manager: refusing to merge PR #${action.number} without the evaluated head SHA.`,
    );
  }
  const args = [
    'pr',
    'merge',
    String(action.number),
    '--squash',
    '--match-head-commit',
    headSha,
  ];
  try {
    gh(args, { dryRun: options.dryRun });
  } catch (error) {
    if (isHeadMovedMergeError(error)) {
      // The head changed after it was reviewed; the next run re-evaluates the
      // PR at its new head instead of failing the whole apply loop.
      console.warn(
        `Project Manager: PR #${action.number} head moved before merge; skipping, the next run re-evaluates.`,
      );
      // No merge happened, so the merge-flow state patches must not record one.
      options.policyDeferred?.set(action.number, '');
      return;
    }
    if (
      !context?.headSha ||
      !isTerminalMergePolicyRefusal(error, action.number)
    ) {
      throw error;
    }

    // Persist the refusal, never the merge-success state. New failures still
    // reach the normal reporter. Only incidents listed in policy.json have a
    // tracking issue.
    const tracker = findMergePolicyTracker(
      process.env.GITHUB_REPOSITORY,
      action.number,
    );
    if (!tracker) {
      // A failed state write must not mask the policy refusal that failed
      // the run; the refusal is simply retried next run.
      try {
        applyAction(context, options);
      } catch (persistError) {
        console.warn(
          `Project Manager: could not persist the merge-policy refusal for PR #${action.number}: ${persistError instanceof Error ? persistError.message : String(persistError)}`,
        );
      }
      throw error;
    }
    const run = process.env.GITHUB_RUN_ID;
    const runLink = /^\d+$/.test(run ?? '')
      ? `\n\nhttps://github.com/${tracker.repository}/actions/runs/${run}`
      : '';
    upsertMergePolicyRefusalComment(
      tracker,
      action.number,
      context.headSha,
      `Project Manager deferred PR #${action.number}: GitHub refused the merge under the base branch policy. Head: \`${context.headSha}\`.${runLink}`,
      options,
    );
    // Persist only after the tracker is notified, so a failed comment is
    // retried on the next run instead of being skipped by the refusal state.
    applyAction(context, options);
    options.policyDeferred.set(
      action.number,
      context.state?.mergePolicyRefusal ?? '',
    );
    console.warn(
      `Project Manager: branch policy refused PR #${action.number}; deferred and recorded on #${tracker.issue}.`,
    );
  }
}

function applyAction(action, options = {}) {
  const dryRun = options.dryRun;
  if (action.type === 'comment') {
    if (action.target === 'pr') {
      gh(['pr', 'comment', String(action.number), '--body', action.body], {
        dryRun,
      });
    } else {
      const issueNumber =
        action.number ??
        resolveIssueNumberByTitle(action.issueSelector?.title, options);
      if (issueNumber) {
        gh(['issue', 'comment', String(issueNumber), '--body', action.body], {
          dryRun,
        });
      } else {
        console.log(
          `[skip] issue selector comments require a resolved issue number: ${action.body}`,
        );
      }
    }
    return;
  }

  if (action.type === 'dispatch-workflow') {
    const args = ['workflow', 'run', action.workflow, '--ref', action.ref];
    for (const [key, value] of Object.entries(action.inputs ?? {})) {
      args.push('-f', `${key}=${String(value)}`);
    }
    gh(args, { dryRun });
    return;
  }

  if (action.type === 'create-or-reuse-issue') {
    const existing = resolveIssueNumberByTitle(action.title, options);
    if (existing) {
      console.log(`Reusing workflow issue #${existing}: ${action.title}`);
      return;
    }
    const args = [
      'issue',
      'create',
      '--title',
      action.title,
      '--body',
      action.body,
    ];
    if ((action.labels ?? []).length > 0) {
      args.push('--label', action.labels.join(','));
    }
    const output = gh(args, { dryRun });
    const match = String(output ?? '').match(/\/issues\/(\d+)/);
    if (match && options.issueByTitle) {
      options.issueByTitle.set(action.title, Number(match[1]));
    }
    return;
  }

  if (action.type === 'review-approved-merge' || action.type === 'merge-pr') {
    applyMerge(action, options);
    return;
  }

  if (action.type === 'rerun-workflow-run') {
    gh(['run', 'rerun', String(action.runId), '--failed'], { dryRun });
    return;
  }

  if (action.type === 'upsert-pr-state') {
    // After a deferred refusal, drop the merge-flow patches the refusal
    // supersedes (they would overwrite it with merge/review progress) and let
    // every other state write through with the refusal carried forward.
    const refusal = options.policyDeferred?.get(action.number);
    let state = action.state;
    if (refusal !== undefined) {
      if (REFUSAL_SUPERSEDED_ACTIONS.has(state.lastAction)) return;
      state = { ...state, mergePolicyRefusal: refusal };
    }
    upsertPrStateComment(action.number, renderStateBody(state), { dryRun });
    return;
  }

  if (action.type === 'direct-merge-review-required') {
    const review = options.reviewByPr?.get(action.number);
    if (action.alignmentCtx && review) {
      const result = alignmentActionsForDecision(action.alignmentCtx, review);
      for (const sub of result?.actions ?? []) {
        applyAction(
          withMergePolicyContext(sub, action.mergePolicyContext),
          options,
        );
      }
      return;
    }
    if (review?.decision === 'merge') {
      applyMerge(action, options);
      return;
    }
    console.log(`Project-manager review required for PR #${action.number}.`);
  }
}

function pickReviewAction(actions) {
  const reviews = (actions ?? []).filter(
    (action) => action.type === 'direct-merge-review-required',
  );
  if (reviews.length === 0) return null;
  // Oldest ready PR first so a busy queue cannot starve early arrivals.
  return [...reviews].sort((left, right) => {
    const leftReady = String(left.readySince ?? '');
    const rightReady = String(right.readySince ?? '');
    if (!leftReady && !rightReady) return 0;
    if (!leftReady) return 1;
    if (!rightReady) return -1;
    return leftReady.localeCompare(rightReady);
  })[0];
}

function writeOutputs(plan, outputPath) {
  if (!outputPath) return;
  const reviewAction = pickReviewAction(plan.actions);
  fs.appendFileSync(
    outputPath,
    [
      `route=${plan.route}`,
      `review_required=${reviewAction ? 'true' : 'false'}`,
      `review_pr_number=${reviewAction?.number ?? ''}`,
      `review_pr_class=${reviewAction?.alignmentCtx?.prClass ?? ''}`,
      `plan_file=${getArg('--plan-file', '')}`,
      '',
    ].join('\n'),
  );
}

function parseReviewJson(value) {
  const parsed =
    typeof value === 'string' && value.trim()
      ? JSON.parse(value)
      : value && typeof value === 'object'
        ? value
        : null;
  if (!parsed) return null;
  return {
    decision: ['merge', 'request_fixes'].includes(parsed.decision)
      ? parsed.decision
      : 'hold',
    reason: String(parsed.reason ?? ''),
    risks: Array.isArray(parsed.risks) ? parsed.risks : [],
    findings: Array.isArray(parsed.findings)
      ? parsed.findings.map((finding) => ({
          title: String(finding?.title ?? ''),
          detail: String(finding?.detail ?? ''),
          suggested_action: String(finding?.suggested_action ?? ''),
        }))
      : [],
    required_human_action: String(parsed.required_human_action ?? ''),
  };
}

function main() {
  const stateFile = getArg('--state-file');
  const applyPlanFile = getArg('--apply-plan');
  const planFile = getArg('--plan-file');
  const reviewJson = getArg('--review-json');
  const githubOutput = getArg('--github-output', process.env.GITHUB_OUTPUT);
  const dryRun = toBoolean(getArg('--dry-run', 'true'));
  const options = {
    route: getArg('--route', 'auto'),
    prThreshold: toNumber(getArg('--pr-threshold'), 5),
    issueThreshold: toNumber(getArg('--issue-threshold'), 5),
    prLimit: toNumber(getArg('--pr-limit'), 10),
    issueLimit: toNumber(getArg('--issue-limit'), 10),
    alignmentMode: getArg(
      '--alignment-mode',
      process.env.PM_ALIGNMENT_MODE ?? 'off',
    ),
    now: getArg('--now', null),
    mergePolicyRevision: process.env.PM_MERGE_POLICY_REVISION ?? '',
  };

  if (applyPlanFile) {
    const plan = readJson(applyPlanFile, { actions: [] });
    const review = parseReviewJson(reviewJson);
    const reviewByPr = new Map();
    if (review) {
      // Must match writeOutputs so the verdict lands on the reviewed PR.
      const reviewAction = pickReviewAction(plan.actions);
      if (reviewAction) reviewByPr.set(reviewAction.number, review);
    }
    const issueByTitle = new Map();
    const policyDeferred = new Map();
    for (const action of plan.actions ?? []) {
      applyAction(action, { dryRun, issueByTitle, reviewByPr, policyDeferred });
    }
    return;
  }

  const snapshot = stateFile
    ? readJson(stateFile, {})
    : collectSnapshot({
        prLimit: options.prLimit,
        issueLimit: options.issueLimit,
      });
  const plan = buildPlan(snapshot, options);
  const json = JSON.stringify(plan, null, 2);
  if (planFile) fs.writeFileSync(planFile, json);
  writeOutputs(plan, githubOutput);
  console.log(json);
}

if (require.main === module) {
  main();
}

module.exports = {
  CLAUDE_ESCALATION_MARKER,
  INTENTIONAL_PR_PRODUCER_EXCLUSIONS,
  ISSUE_MARKER,
  PR_PRODUCER_REGISTRY,
  STATE_MARKER,
  alignmentActionsForDecision,
  attachRepairRunsToPullRequest,
  buildPlan,
  classifyPrForAlignment,
  creationTimeAutomationNeedsReview,
  decidePrAction,
  deriveCheckStatusFromPrChecks,
  deriveCheckStatusFromRollup,
  detectPrProducingWorkflows,
  findMergePolicyTracker,
  isHeadMovedMergeError,
  isTerminalMergePolicyRefusal,
  isTrustedStateComment,
  latestProjectManagerState,
  firstKnownCheckStatus,
  hasMaintainerRejection,
  mergePolicyFingerprint,
  hydrateSnapshot,
  latestRebaseNoop,
  lowLoadEligibleEntries,
  planIssueRoute,
  planLowLoadRoute,
  planPrRoute,
  parseFixReviewSummaryComment,
  parseRebaseSummaryComment,
  parseReviewJson,
  parseStateComment,
  pickReviewAction,
  renderStateBody,
  registryCoverage,
  reviewSignalsPassed,
  duplicateAutomationPrActions,
  safeIssueForFix,
  scheduleHealth,
  selectPrInspectionCandidates,
  selectRoute,
  staleCodeReviewNeedsRebase,
};
