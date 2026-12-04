#!/usr/bin/env node

/**
 * Label-taxonomy audit — MNT-E05
 *
 * Keeps `policy.json` `labels` the single authoritative label taxonomy by
 * reporting drift between the policy file, the repo's actual labels, and
 * label usage across all issues+PRs. Four disjoint buckets:
 *
 *   missingFromPolicy — repo labels with no policy entry (orphans), with usage
 *   missingFromRepo   — policy labels the repo does not have
 *   unused            — policy-tracked labels applied to zero issues/PRs
 *   drifted           — repo labels whose color/description differ from policy
 *
 * Usage:
 *   node label-taxonomy-audit.cjs --repo owner/repo \
 *       [--policy-file path] [--summary-file path] [--max-items n] [--json]
 *
 * `--summary-file` writes the Markdown report to a file so stdout carries
 * only `::warning` annotations and a one-line status. Always exits 0 —
 * this is an observability tool, not a gate.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  normalizeColor,
  normalizeDescription,
} = require('./lib/workflow-labels-diff.cjs');

const ISSUES_PAGE_SIZE = 100;
const DEFAULT_MAX_ITEMS = 5000;
// gh api page payloads of `repos/{repo}/issues` routinely exceed
// execFileSync's 1MB default maxBuffer; a silently truncated payload fails
// the JSON parse and skews usage counts, so buffer generously.
const GH_MAX_BUFFER = 64 * 1024 * 1024;
const REPORT_BUCKET_CAP = 30;

// ── CLI helpers ──────────────────────────────────────────────

function getArg(name) {
  const idx = process.argv.indexOf(name);
  return idx === -1 ? null : (process.argv[idx + 1] ?? null);
}

function ghExec(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GH_MAX_BUFFER,
    env: { ...process.env, GH_PAGER: 'cat' },
  });
}

// ── Inputs ───────────────────────────────────────────────────

function loadPolicyLabels(policyFile) {
  const resolved = path.resolve(policyFile);
  const policy = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  const labels = policy && typeof policy === 'object' ? policy.labels : null;
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) {
    throw new Error(`No "labels" object found in ${resolved}`);
  }
  return labels;
}

function listRepoLabels(run = ghExec) {
  const stdout = run([
    'label',
    'list',
    '--json',
    'name,color,description',
    '--limit',
    '1000',
  ]);
  const parsed = JSON.parse(String(stdout ?? ''));
  if (!Array.isArray(parsed)) {
    throw new Error('gh label list did not return a JSON array');
  }
  return parsed;
}

// Usage counts cover every issue and PR (the REST issues endpoint returns
// both). `state=all` is explicit because the endpoint defaults to `state=open`,
// which would silently scan only a fraction of the items.
function collectLabelUsage(
  repo,
  { run = ghExec, maxItems = DEFAULT_MAX_ITEMS } = {},
) {
  const usage = new Map();
  let scanned = 0;
  let truncated = false;

  for (let page = 1; page <= 100; page += 1) {
    if (scanned >= maxItems) {
      truncated = true;
      break;
    }
    let items;
    try {
      const stdout = run([
        'api',
        `repos/${repo}/issues?state=all&per_page=${ISSUES_PAGE_SIZE}&page=${page}`,
      ]);
      items = JSON.parse(String(stdout ?? ''));
    } catch {
      // A failed page read leaves usage counts understated rather than
      // crashing the audit; mark truncated so the report says so.
      truncated = true;
      break;
    }
    if (!Array.isArray(items) || items.length === 0) break;

    for (const item of items) {
      if (scanned >= maxItems) {
        truncated = true;
        break;
      }
      scanned += 1;
      for (const label of item.labels || []) {
        const key = String(label?.name ?? '').toLowerCase();
        if (key) usage.set(key, (usage.get(key) || 0) + 1);
      }
    }
    if (items.length < ISSUES_PAGE_SIZE) break;
  }

  return { usage, scanned, truncated };
}

// ── Core analysis ────────────────────────────────────────────

function auditTaxonomy({ policyLabels, repoLabels, usage }) {
  const policyEntries = Object.entries(policyLabels).map(([name, meta]) => ({
    name,
    color: meta?.color ?? '',
    description: meta?.description ?? '',
  }));
  const repoByKey = new Map(
    repoLabels.map((label) => [String(label.name).toLowerCase(), label]),
  );
  const policyByKey = new Map(
    policyEntries.map((entry) => [entry.name.toLowerCase(), entry]),
  );

  const missingFromPolicy = repoLabels
    .filter((label) => !policyByKey.has(String(label.name).toLowerCase()))
    .map((label) => ({
      name: String(label.name),
      usage: usage.get(String(label.name).toLowerCase()) || 0,
    }))
    .sort((a, b) => b.usage - a.usage || a.name.localeCompare(b.name));

  const missingFromRepo = policyEntries
    .filter((entry) => !repoByKey.has(entry.name.toLowerCase()))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  // Orphans are excluded: bucket 1 already reports them with their usage.
  const unused = policyEntries
    .filter((entry) => {
      const key = entry.name.toLowerCase();
      return repoByKey.has(key) && !usage.get(key);
    })
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const drifted = [];
  for (const entry of policyEntries) {
    const found = repoByKey.get(entry.name.toLowerCase());
    if (!found) continue;
    const colorDrift =
      normalizeColor(found.color) !== normalizeColor(entry.color);
    const descriptionDrift =
      normalizeDescription(found.description) !==
      normalizeDescription(entry.description);
    if (colorDrift || descriptionDrift) {
      drifted.push({
        name: String(found.name),
        colorDrift,
        descriptionDrift,
        repoColor: normalizeColor(found.color),
        policyColor: normalizeColor(entry.color),
        repoDescription: normalizeDescription(found.description),
        policyDescription: normalizeDescription(entry.description),
      });
    }
  }
  drifted.sort((a, b) => a.name.localeCompare(b.name));

  return {
    policyCount: policyEntries.length,
    repoCount: repoLabels.length,
    missingFromPolicy,
    missingFromRepo,
    unused,
    drifted,
  };
}

// ── Formatting ───────────────────────────────────────────────

function clipList(items, cap) {
  if (items.length <= cap) return { shown: items, overflow: 0 };
  return { shown: items.slice(0, cap), overflow: items.length - cap };
}

function renderReport(
  result,
  { scanned, truncated, bucketCap = REPORT_BUCKET_CAP } = {},
) {
  const lines = [
    '## Label-taxonomy audit',
    '',
    `Policy labels: **${result.policyCount}** · Repo labels: **${result.repoCount}** · Usage scanned across **${scanned}** issue(s)/PR(s)${truncated ? ' — truncated at `--max-items`' : ''}`,
    '',
  ];

  const buckets = [
    {
      title: `Missing from policy (orphans): ${result.missingFromPolicy.length}`,
      entries: result.missingFromPolicy,
      render: (entry) => `- \`${entry.name}\` — ${entry.usage} use(s)`,
    },
    {
      title: `Missing from repo: ${result.missingFromRepo.length}`,
      entries: result.missingFromRepo,
      render: (name) => `- \`${name}\``,
    },
    {
      title: `Unused policy labels (0 issues/PRs): ${result.unused.length}`,
      entries: result.unused,
      render: (name) => `- \`${name}\``,
    },
    {
      title: `Metadata drift vs policy: ${result.drifted.length}`,
      entries: result.drifted,
      render: (entry) => {
        const parts = [];
        if (entry.colorDrift)
          parts.push(`color \`${entry.repoColor}\` ≠ \`${entry.policyColor}\``);
        if (entry.descriptionDrift)
          parts.push(
            `description "${entry.repoDescription}" ≠ "${entry.policyDescription}"`,
          );
        return `- \`${entry.name}\` — ${parts.join(' · ')}`;
      },
    },
  ];

  for (const bucket of buckets) {
    lines.push(`### ${bucket.title}`);
    lines.push('');
    if (bucket.entries.length === 0) {
      lines.push('None. Taxonomy matches policy for this bucket.');
    } else {
      const { shown, overflow } = clipList(bucket.entries, bucketCap);
      for (const entry of shown) lines.push(bucket.render(entry));
      if (overflow > 0) {
        lines.push(
          `- … and ${overflow} more (see \`--json\` output for the full list)`,
        );
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

function annotationText(text) {
  return String(text).replace(/%/g, '%25').replace(/\r?\n/g, '%0A');
}

function emitAnnotations(result) {
  const signals = [
    ['missingFromPolicy', result.missingFromPolicy.map((e) => e.name)],
    ['missingFromRepo', result.missingFromRepo],
    ['unused', result.unused],
    ['drifted', result.drifted.map((e) => e.name)],
  ];
  for (const [bucket, names] of signals) {
    if (names.length === 0) continue;
    const preview = names.slice(0, 10).join(', ');
    const more = names.length > 10 ? ` (+${names.length - 10} more)` : '';
    console.log(
      `::warning title=Label taxonomy::${bucket} has ${names.length} entr${names.length === 1 ? 'y' : 'ies'}: ${preview}${more}`,
    );
  }
}

// ── Main ─────────────────────────────────────────────────────

function main() {
  const repo = getArg('--repo') || process.env.GITHUB_REPOSITORY || '';
  const policyFile =
    getArg('--policy-file') || path.join(__dirname, '..', 'policy.json');
  const summaryFile = getArg('--summary-file') || '';
  const jsonMode = process.argv.includes('--json');
  const maxItems = parseInt(
    getArg('--max-items') ?? String(DEFAULT_MAX_ITEMS),
    10,
  );

  if (!repo) {
    console.error(
      'Error: --repo or GITHUB_REPOSITORY env required. Usage: node label-taxonomy-audit.cjs --repo owner/repo',
    );
    process.exit(1);
  }

  const policyLabels = loadPolicyLabels(policyFile);
  const repoLabels = listRepoLabels();
  const { usage, scanned, truncated } = collectLabelUsage(repo, { maxItems });
  const result = auditTaxonomy({ policyLabels, repoLabels, usage });

  const report = renderReport(result, { scanned, truncated });

  if (summaryFile) {
    fs.writeFileSync(summaryFile, report);
  } else if (!jsonMode) {
    process.stdout.write(`${report}\n`);
  }

  emitAnnotations(result);

  const totalDrift =
    result.missingFromPolicy.length +
    result.missingFromRepo.length +
    result.unused.length +
    result.drifted.length;
  console.log(
    `Label-taxonomy audit: ${totalDrift === 0 ? 'clean' : `${totalDrift} finding(s)`} across ${result.policyCount} policy / ${result.repoCount} repo label(s), ${scanned} item(s) scanned${truncated ? ' (truncated)' : ''}.`,
  );

  if (jsonMode) {
    console.log(JSON.stringify({ ...result, scanned, truncated }, null, 2));
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  auditTaxonomy,
  collectLabelUsage,
  emitAnnotations,
  listRepoLabels,
  loadPolicyLabels,
  renderReport,
};
