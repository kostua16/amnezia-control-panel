/* eslint-disable @typescript-eslint/no-require-imports */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { evaluatePrPolicy, readJson } = require('../evaluate-pr-policy.cjs');

const policy = readJson(path.join(__dirname, '..', '..', 'policy.json'));
const auditSafePr = {
  headRefName: policy.auditSafe.safeBranchPrefix + '12345',
  labels: ['ai-review-passed', 'security-review-passed'],
};

function makePr(overrides = {}) {
  return {
    title: 'feat: update implementation',
    labels: [],
    headRefName: 'codex/example',
    baseRefName: 'main',
    isDraft: false,
    isCrossRepository: false,
    ...overrides,
  };
}

test('blocks committed graphify generated state', () => {
  const result = evaluatePrPolicy(makePr(), policy, [
    {
      filename: 'graphify-out/graph.json',
      additions: 1,
      deletions: 1,
    },
  ]);

  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.match(result.blocked_reason, /local cache/);
  assert.deepEqual(result.generated_state.matched_generated_state_paths, [
    'graphify-out/graph.json',
  ]);
});

test('carries maintainer associations into the evaluated policy output', () => {
  const result = evaluatePrPolicy(makePr(), policy, []);

  assert.deepEqual(
    result.maintainerAssociations,
    policy.maintainerAssociations,
  );
});

test('sets maintainer_approved true when label is present', () => {
  const result = evaluatePrPolicy(
    makePr({ labels: ['maintainer-approved'] }),
    policy,
    [],
  );

  assert.equal(result.maintainer_approved, true);
});

test('defaults required_pass_labels when maintainer-approved on other-class PR', () => {
  const result = evaluatePrPolicy(
    makePr({ labels: ['maintainer-approved'], headRefName: 'user/feature' }),
    policy,
    [{ filename: 'src/app/page.tsx', additions: 5, deletions: 2 }],
  );

  assert.equal(result.maintainer_approved, true);
  assert.deepEqual(result.required_pass_labels, [
    'ai-review-passed',
    'security-review-passed',
  ]);
});

test('does not override required_pass_labels when maintainer-approved on trusted branch', () => {
  const result = evaluatePrPolicy(
    makePr({
      headRefName: policy.trustedPlanning.branchPrefixes[0] + '123',
      labels: ['maintainer-approved', 'ai-review-passed'],
    }),
    policy,
    [{ filename: '.planning/roadmap.md', additions: 3, deletions: 1 }],
  );

  assert.equal(result.maintainer_approved, true);
  assert.deepEqual(result.required_pass_labels, [
    'ai-review-passed',
    'security-review-passed',
  ]);
});

test('trusts mergify configuration branches as automation-fix', () => {
  // Mergify opens config-migration PRs (e.g. deprecated-syntax updates) from
  // mergify/configuration-* branches. They must classify as trusted
  // automation so the finalizer can merge them once review labels and
  // required checks pass; backport branches (mergify/bp/*) stay untrusted.
  const result = evaluatePrPolicy(
    makePr({
      headRefName:
        'mergify/configuration-deprecated-update/merge_queue_mode_to_scopes',
      labels: ['ai-review-passed', 'security-review-passed'],
    }),
    policy,
    [{ filename: '.mergify.yml', additions: 3, deletions: 0 }],
  );

  assert.equal(result.pr_class, 'automation-fix');
  assert.equal(result.eligible, true);
  assert.equal(result.manual_only, false);
  assert.equal(result.blocked_reason, null);
  assert.deepEqual(result.required_pass_labels, [
    'ai-review-passed',
    'security-review-passed',
  ]);
});

test('keeps mergify backport branches outside trusted automation', () => {
  const result = evaluatePrPolicy(
    makePr({
      headRefName: 'mergify/bp/main-abcdef1',
      labels: ['ai-review-passed', 'security-review-passed'],
    }),
    policy,
    [{ filename: '.mergify.yml', additions: 3, deletions: 0 }],
  );

  assert.equal(result.pr_class, 'other');
  // Untrusted non-dependabot PRs evaluate eligible to null (the trailing
  // dependabotUpdate && … operand), not false — both mean "human merge".
  assert.equal(result.eligible, null);
  assert.equal(result.manual_only, false);
});

test('blocks mergify configuration branches that touch out-of-scope paths', () => {
  // The mergify/configuration- trust lane is bounded by its per-prefix allow
  // list (.mergify.yml only): a PR carrying source or manifest changes must
  // fall back to manual merge even with both review labels present.
  const result = evaluatePrPolicy(
    makePr({
      headRefName: 'mergify/configuration-deprecated-update/queue_mode',
      labels: ['ai-review-passed', 'security-review-passed'],
    }),
    policy,
    [
      { filename: '.mergify.yml', additions: 3, deletions: 0 },
      { filename: 'src/lib/server-example.ts', additions: 12, deletions: 4 },
      { filename: 'package.json', additions: 1, deletions: 1 },
    ],
  );

  assert.equal(result.pr_class, 'automation-fix');
  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.match(result.blocked_reason, /allow list/);
});

test('keeps mergify configuration branches manual when editing the legacy workflow-path config', () => {
  // .github/** is repo-wide manual-only and this lane gets no manual-path
  // exemption: the legacy .github/workflows/mergify.yml location must stay
  // human-merged even though it is a Mergify config file.
  const result = evaluatePrPolicy(
    makePr({
      headRefName: 'mergify/configuration-x',
      labels: ['ai-review-passed', 'security-review-passed'],
    }),
    policy,
    [
      {
        filename: '.github/workflows/mergify.yml',
        additions: 2,
        deletions: 2,
      },
    ],
  );

  assert.equal(result.pr_class, 'automation-fix');
  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
});

test('keeps broad automation lanes auto-merging source changes without an allowlist entry', () => {
  // Prefixes without a trustedAutomationAllowedPaths entry (e.g.
  // claude-fix-issue-*) keep the broad automation lane. If the undefined
  // entry ever regressed to "treat as restricted", every existing
  // automation lane would silently lose auto-merge eligibility.
  const result = evaluatePrPolicy(
    makePr({
      headRefName: 'claude-fix-issue-4242',
      labels: ['ai-review-passed', 'security-review-passed'],
    }),
    policy,
    [{ filename: 'src/lib/server-example.ts', additions: 10, deletions: 2 }],
  );

  assert.equal(result.pr_class, 'automation-fix');
  assert.equal(result.eligible, true);
  assert.equal(result.manual_only, false);
  assert.equal(result.blocked_reason, null);
});

test('fails closed when an allow-listed automation branch reports no files', () => {
  // files.length > 0 is part of the allow-list gate: an empty file payload
  // cannot prove every changed path is inside the allow list, so the branch
  // falls back to manual merge instead of auto-merging unproven changes.
  const result = evaluatePrPolicy(
    makePr({
      headRefName: 'mergify/configuration-deprecated-update/queue_mode',
      labels: ['ai-review-passed', 'security-review-passed'],
    }),
    policy,
    [],
  );

  assert.equal(result.pr_class, 'automation-fix');
  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.match(result.blocked_reason, /allow list/);
});

test('rejects a non-array trusted automation allowlist entry at validation', () => {
  // A bare-string entry is a policy.json type error: validatePolicy must
  // throw at the boundary instead of coercing it to [] and surfacing a
  // confusing evaluation-time blocked_reason.
  const malformed = structuredClone(policy);
  malformed.trustedAutomationAllowedPaths['mergify/configuration-'] =
    '.mergify.yml';

  assert.throws(
    () => evaluatePrPolicy(makePr(), malformed, []),
    /must be an array of path globs/,
  );
});

test('rejects an allowlist key that drifted from trustedAutomationBranchPrefixes', () => {
  // A typo'd key (mergify/configuration instead of mergify/configuration-)
  // used to resolve to undefined at evaluation time and silently restore
  // the unrestricted broad lane for the real prefix; validation must
  // catch the drift instead.
  const drifted = structuredClone(policy);
  drifted.trustedAutomationAllowedPaths['mergify/configuration'] = [
    '.mergify.yml',
  ];

  assert.throws(
    () => evaluatePrPolicy(makePr(), drifted, []),
    /must match a trustedAutomationBranchPrefixes entry/,
  );
});

test('applies the narrowest allow list when trusted prefixes overlap', () => {
  // Overlapping prefixes must resolve order-independently to the longest
  // match: a broad "mergify/" lane listed before the narrow
  // "mergify/configuration-" lane cannot bypass the narrow allow list and
  // auto-merge a source change.
  for (const order of [
    ['mergify/', 'mergify/configuration-'],
    ['mergify/configuration-', 'mergify/'],
  ]) {
    const overlapping = structuredClone(policy);
    overlapping.trustedAutomationBranchPrefixes = order;

    const result = evaluatePrPolicy(
      makePr({
        headRefName: 'mergify/configuration-deprecated-update/queue_mode',
        labels: ['ai-review-passed', 'security-review-passed'],
      }),
      overlapping,
      [{ filename: 'src/lib/server-example.ts', additions: 3, deletions: 1 }],
    );

    assert.equal(result.pr_class, 'automation-fix');
    assert.equal(result.eligible, false);
    assert.equal(result.manual_only, true);
    assert.match(result.blocked_reason, /allow list/);
  }
});

test('inherits the broader allow list when a narrower overlapping prefix has none', () => {
  // The narrow prefix carries no entry of its own: it must inherit the
  // broader matching prefix's allow list rather than fail open to the
  // unrestricted automation lane, while the allow-listed files themselves
  // still auto-merge.
  const overlapping = structuredClone(policy);
  overlapping.trustedAutomationBranchPrefixes.push('mergify/');
  overlapping.trustedAutomationAllowedPaths['mergify/'] = ['.mergify.yml'];
  delete overlapping.trustedAutomationAllowedPaths['mergify/configuration-'];

  const blocked = evaluatePrPolicy(
    makePr({
      headRefName: 'mergify/configuration-deprecated-update/queue_mode',
      labels: ['ai-review-passed', 'security-review-passed'],
    }),
    overlapping,
    [{ filename: 'src/lib/server-example.ts', additions: 3, deletions: 1 }],
  );

  assert.equal(blocked.pr_class, 'automation-fix');
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.manual_only, true);
  assert.match(blocked.blocked_reason, /allow list/);

  const allowed = evaluatePrPolicy(
    makePr({
      headRefName: 'mergify/configuration-deprecated-update/queue_mode',
      labels: ['ai-review-passed', 'security-review-passed'],
    }),
    overlapping,
    [{ filename: '.mergify.yml', additions: 3, deletions: 0 }],
  );

  assert.equal(allowed.pr_class, 'automation-fix');
  assert.equal(allowed.eligible, true);
  assert.equal(allowed.manual_only, false);
  assert.equal(allowed.blocked_reason, null);
});

test('keeps normal source changes out of generated-state policy', () => {
  const result = evaluatePrPolicy(makePr(), policy, [
    {
      filename: 'src/lib/api-response.ts',
      additions: 3,
      deletions: 1,
    },
  ]);

  assert.equal(result.manual_only, false);
  assert.equal(result.blocked_reason, null);
  assert.equal(result.generated_state.eligible, true);
  assert.deepEqual(result.generated_state.matched_generated_state_paths, []);
});

test('allows audit-safe source changes up to relaxed file and line limits', () => {
  const files = [
    {
      filename: 'src/components/dashboard/panel-card-expanded.tsx',
      additions: 1,
      deletions: 12,
    },
    {
      filename: 'src/components/dashboard/resource-monitor.tsx',
      additions: 2,
      deletions: 21,
    },
    {
      filename: 'src/components/dashboard/traffic-stats.tsx',
      additions: 1,
      deletions: 9,
    },
    {
      filename: 'src/lib/__tests__/usage-colors.test.ts',
      additions: 41,
      deletions: 0,
    },
    {
      filename: 'src/lib/usage-colors.ts',
      additions: 13,
      deletions: 0,
    },
    {
      filename: 'src/types/api.ts',
      additions: 1,
      deletions: 0,
    },
  ];

  const result = evaluatePrPolicy(makePr(auditSafePr), policy, files);

  assert.equal(result.eligible, true);
  assert.equal(result.manual_only, false);
  assert.equal(result.blocked_reason, null);
  assert.equal(result.audit_safe.changed_files_count, 6);
  assert.equal(result.audit_safe.total_changed_lines, 101);
  assert.equal(result.audit_safe.max_files, 10);
  assert.equal(result.audit_safe.max_changed_lines, 400);
});

test('keeps sensitive audit-safe library paths manual-only', () => {
  const result = evaluatePrPolicy(makePr(auditSafePr), policy, [
    {
      filename: 'src/lib/auth.ts',
      additions: 1,
      deletions: 1,
    },
  ]);

  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.match(result.blocked_reason, /manual-only paths/);
  assert.deepEqual(result.audit_safe.matched_manual_paths, ['src/lib/auth.ts']);
});

test('keeps sensitive audit-safe type paths manual-only', () => {
  const result = evaluatePrPolicy(makePr(auditSafePr), policy, [
    {
      filename: 'src/types/user.ts',
      additions: 1,
      deletions: 1,
    },
  ]);

  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.match(result.blocked_reason, /manual-only paths/);
  assert.deepEqual(result.audit_safe.matched_manual_paths, [
    'src/types/user.ts',
  ]);
});

test('keeps audit-safe PRs with unknown line counts manual-only', () => {
  const result = evaluatePrPolicy(makePr(auditSafePr), policy, [
    'src/lib/usage-colors.ts',
  ]);

  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.match(result.blocked_reason, /changed line counts unavailable/);
  assert.deepEqual(result.audit_safe.unknown_line_paths, [
    'src/lib/usage-colors.ts',
  ]);
});

test('keeps audit-safe PRs with unavailable changed files manual-only', () => {
  const result = evaluatePrPolicy(makePr(auditSafePr), policy, []);

  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.equal(
    result.blocked_reason,
    'audit-safe changed files are unavailable',
  );
});

test('audit-safe findings ledger rides safe-lane PRs', () => {
  // The findings ledger is a machine-generated data file that every audit-fix
  // run appends to; it is exempted by exact path so it can ride audit PRs.
  const result = evaluatePrPolicy(makePr(auditSafePr), policy, [
    { filename: '.planning/audit-backlog.json', additions: 4, deletions: 1 },
    { filename: 'src/hooks/use-x.ts', additions: 5, deletions: 2 },
  ]);

  assert.equal(result.audit_safe.eligible, true);
  assert.equal(result.eligible, true);
  assert.equal(result.manual_only, false);
  assert.deepEqual(result.audit_safe.matched_manual_paths, []);
  assert.deepEqual(result.audit_safe.disallowed_paths, []);
  assert.deepEqual(result.matched_manual_paths, []);
});

test('other planning paths still force audit-safe PRs into the manual lane', () => {
  const result = evaluatePrPolicy(makePr(auditSafePr), policy, [
    { filename: '.planning/other.md', additions: 2, deletions: 0 },
    { filename: 'src/hooks/use-x.ts', additions: 5, deletions: 2 },
  ]);

  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.deepEqual(result.audit_safe.matched_manual_paths, [
    '.planning/other.md',
  ]);
});

test('missing ledgerPath config fails closed onto the manual lane', () => {
  const localPolicy = JSON.parse(JSON.stringify(policy));
  delete localPolicy.auditSafe.ledgerPath;

  const result = evaluatePrPolicy(makePr(auditSafePr), localPolicy, [
    { filename: '.planning/audit-backlog.json', additions: 4, deletions: 1 },
    { filename: 'src/hooks/use-x.ts', additions: 5, deletions: 2 },
  ]);

  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.deepEqual(result.audit_safe.matched_manual_paths, [
    '.planning/audit-backlog.json',
  ]);
});

test('the findings ledger still counts toward audit-safe file limits', () => {
  const files = Array.from({ length: 10 }, (_, index) => ({
    filename: `src/hooks/use-${index}.ts`,
    additions: 2,
    deletions: 1,
  }));
  files.push({
    filename: '.planning/audit-backlog.json',
    additions: 4,
    deletions: 1,
  });

  const result = evaluatePrPolicy(makePr(auditSafePr), policy, files);

  assert.equal(result.eligible, false);
  assert.equal(result.manual_only, true);
  assert.match(result.blocked_reason, /exceeds limit 10/);
});
