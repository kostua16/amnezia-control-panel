/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { load } = require('js-yaml');

const {
  resolveAllowedBots,
  formatAllowedBots,
} = require('../resolve-allowed-bots.cjs');

const policyPath = path.join(__dirname, '..', '..', 'policy.json');
const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));

const livePolicy = () => JSON.parse(fs.readFileSync(policyPath, 'utf8'));

test('policy ships interactive and orchestrated profiles of exact logins', () => {
  const live = livePolicy();
  assert.ok(live.allowedBots.profiles.interactive.includes('claude[bot]'));
  assert.ok(
    live.allowedBots.profiles.interactive.includes('github-actions[bot]'),
  );
  assert.equal(
    live.allowedBots.profiles.interactive.includes('github-actions'),
    false,
  );
  assert.deepEqual(live.allowedBots.profiles.orchestrated, [
    'github-actions',
    'github-actions[bot]',
    'claude[bot]',
  ]);
});

test('orchestrated profile keeps github-actions and github-actions[bot] distinct', () => {
  const logins = resolveAllowedBots(policy, { profile: 'orchestrated' });
  assert.ok(logins.includes('github-actions'));
  assert.ok(logins.includes('github-actions[bot]'));
  assert.equal(new Set(logins).size, logins.length);
});

test('interactive profile resolves without the unbracketed github-actions login', () => {
  assert.deepEqual(resolveAllowedBots(policy, { profile: 'interactive' }), [
    'claude[bot]',
    'github-actions[bot]',
  ]);
});

test('empty profile and override yields no allowed bots', () => {
  assert.deepEqual(resolveAllowedBots(policy, {}), []);
});

test('unknown profile fails closed', () => {
  assert.throws(
    () => resolveAllowedBots(policy, { profile: 'wildcard' }),
    /unknown allowed-bots profile/,
  );
});

test('missing policy profiles fail closed', () => {
  assert.throws(
    () => resolveAllowedBots({}, { profile: 'orchestrated' }),
    /missing allowedBots.profiles/,
  );
});

test('explicit override wins and is validated', () => {
  assert.deepEqual(
    resolveAllowedBots(policy, {
      profile: 'orchestrated',
      override: 'github-actions[bot],kilo-code-bot',
    }),
    ['github-actions[bot]', 'kilo-code-bot'],
  );
});

test('override and profile reject wildcards and empty logins', () => {
  assert.throws(
    () => resolveAllowedBots(policy, { override: '*' }),
    /wildcard/,
  );
  assert.throws(
    () =>
      resolveAllowedBots(
        { allowedBots: { profiles: { orchestrated: ['github-actions*'] } } },
        { profile: 'orchestrated' },
      ),
    /wildcard/,
  );
  assert.throws(
    () =>
      resolveAllowedBots(
        { allowedBots: { profiles: { orchestrated: [] } } },
        { profile: 'orchestrated' },
      ),
    /non-empty/,
  );
});

test('formatAllowedBots is comma-joined without spaces', () => {
  assert.equal(
    formatAllowedBots(['github-actions', 'github-actions[bot]', 'claude[bot]']),
    'github-actions,github-actions[bot],claude[bot]',
  );
});

const OVERRIDES = new Map([
  ['workflows/triage.yml', 'github-actions[bot],kilo-code-bot'],
  ['workflows/issue-catch-up.yml', 'github-actions[bot]'],
]);

test('workflow and action callers use profiles instead of hardcoded bot lists', () => {
  const repoGithub = path.join(__dirname, '..', '..', '..');
  const offenders = [];
  const exceptions = new Map(OVERRIDES);

  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.ya?ml$/.test(ent.name)) continue;
      const rel = path.relative(repoGithub, full).split(path.sep).join('/');
      const doc = load(fs.readFileSync(full, 'utf8'));
      const jobs = doc.runs ? [doc.runs] : Object.values(doc.jobs ?? {});
      for (const job of jobs) {
        if (
          job.with?.['allowed-bots'] !== undefined ||
          job.with?.allowed_bots !== undefined
        ) {
          offenders.push(rel);
        }
        const steps = job.steps ?? [];
        const envBlocks = [doc.env, job.env, ...steps.map((step) => step.env)];
        const hardcodedEnv = envBlocks.some((env) =>
          Object.entries(env ?? {}).some(
            ([key, value]) =>
              /^allowed[-_]?bots$/i.test(key) &&
              typeof value === 'string' &&
              /(?:\[bot\]|github-actions\s*,)/.test(value),
          ),
        );
        const embedded = [
          ...envBlocks.flatMap((env) => Object.values(env ?? {})),
          ...steps.map((step) => step.run),
        ];
        if (
          hardcodedEnv ||
          embedded.some(
            (value) =>
              typeof value === 'string' &&
              /allowed[-_]bots:\s*['"][^'"]*(?:\[bot\]|github-actions,)[^'"]*['"]/.test(
                value,
              ),
          )
        ) {
          offenders.push(rel);
        }
        for (const [index, step] of steps.entries()) {
          const nativeValue = step.with?.allowed_bots;
          if (
            nativeValue !== undefined &&
            !(
              rel === 'actions/run-claude-params/action.yml' &&
              nativeValue ===
                '${{ steps.resolve-allowed-bots.outputs.allowed_bots }}'
            )
          ) {
            offenders.push(rel);
          }
          const value = step.with?.['allowed-bots'];
          if (value === undefined || value === '${{ inputs.allowed-bots }}')
            continue;
          if (
            value === '${{ steps.workflow-bot-policy.outputs.allowed_bots }}'
          ) {
            const prior = steps.slice(0, index);
            // The policy may be materialized either by a nested actions/checkout
            // (with.path + with.ref) or by plain `git show` from POLICY_SHA
            // (run + env). Both forms must source it from the exact
            // github.workflow_sha expression, and the git show form must read
            // from that SHA and write both artifacts the resolver loads.
            const policyJson =
              '.git/workflow-bot-policy/.github/workflows/policy.json';
            const policyResolver =
              '.git/workflow-bot-policy/.github/workflows/scripts/resolve-allowed-bots.cjs';
            const materializesPolicy = prior.some((candidate) => {
              if (
                rel !== 'workflows/pr-improve.yml' &&
                candidate.with?.path === '.git/workflow-bot-policy'
              ) {
                return candidate.with?.ref === '${{ github.workflow_sha }}';
              }
              const run =
                typeof candidate.run === 'string' ? candidate.run : '';
              return (
                candidate.env?.POLICY_SHA === '${{ github.workflow_sha }}' &&
                run.includes('$POLICY_SHA:.github/workflows/policy.json') &&
                run.includes(
                  '$POLICY_SHA:.github/workflows/scripts/resolve-allowed-bots.cjs',
                ) &&
                run.includes(policyJson) &&
                run.includes(policyResolver)
              );
            });
            const resolver = prior.find(
              (candidate) => candidate.id === 'workflow-bot-policy',
            );
            assert.equal(materializesPolicy, true, rel);
            assert.match(resolver?.run ?? '', /resolve-allowed-bots\.cjs/, rel);
            assert.equal(step.with['allowed-bots-profile'], undefined, rel);
            continue;
          }
          if (exceptions.has(rel) && value === exceptions.get(rel)) {
            exceptions.delete(rel);
            continue;
          }
          offenders.push(rel);
        }
      }
    }
  }

  walk(path.join(repoGithub, 'workflows'));
  walk(path.join(repoGithub, 'actions'));
  assert.deepEqual(offenders, []);
  assert.deepEqual([...exceptions], []);
});

test('PR Improve restores the original setup actions before post-job cleanup', () => {
  const workflow = load(
    fs.readFileSync(path.join(__dirname, '..', '..', 'pr-improve.yml'), 'utf8'),
  );
  const steps = workflow.jobs.improve.steps;
  const capture = steps.findIndex(
    (step) => step.id === 'action-cleanup-source',
  );
  const setup = steps.findIndex(
    (step) => step.uses === './.github/actions/setup-environment',
  );
  const switchBase = steps.findIndex((step) =>
    step.run?.includes('git checkout'),
  );
  assert.ok(capture >= 0 && capture < setup && setup < switchBase);
  assert.match(steps[capture].run, /git rev-parse HEAD/);

  const restore = steps.at(-1);
  assert.equal(
    restore.if,
    "always() && steps.action-cleanup-source.outputs.sha != ''",
  );
  assert.equal(
    restore.env.ACTION_CLEANUP_SHA,
    '${{ steps.action-cleanup-source.outputs.sha }}',
  );
  assert.match(
    restore.run,
    /git restore --source="\$ACTION_CLEANUP_SHA" --worktree/,
  );
  assert.match(
    restore.run,
    /\.github\/actions\/setup-environment\/action\.yml \.github\/actions\/log-rate-limit/,
  );
});

test('each policy list entry must contain exactly one login', () => {
  for (const login of [
    'github-actions,claude[bot]',
    'first\nsecond',
    'first second',
  ]) {
    assert.throws(
      () =>
        resolveAllowedBots(
          { allowedBots: { profiles: { invalid: [login] } } },
          { profile: 'invalid' },
        ),
      /invalid login/,
    );
  }
  assert.throws(
    () => resolveAllowedBots(policy, { override: 'first,,second' }),
    /empty login/,
  );
});
