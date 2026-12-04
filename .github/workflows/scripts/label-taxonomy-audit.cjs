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
 * Output split: stdout carries the Markdown report (or the `--json`
 * document) only — `::warning` annotations and the status line go to
 * stderr so `--json | jq` stays parseable. Always exits 0, even on
 * runtime failure (bad policy file, gh error, unwritable summary): the
 * failure is reported as an `::error::` annotation plus a failure summary
 * so the caller's step summary still renders, and `--json` mode adds an
 * `{error, incomplete}` document on stdout so machine consumers see the
 * failure instead of an empty stream. This is an observability
 * tool, not a gate; only invalid usage (missing --repo) exits 1.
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
const DEFAULT_MAX_PAGES = 100;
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

// `parseInt` alone is not validation: NaN makes every cap comparison false
// (truncation silently disabled), 0 scans nothing, and lax parsing silently
// accepts `150abc`/`5.9`/`1e9` as 150/5/1. Only a canonical positive-integer
// string counts; anything else falls back to the default so a bad flag
// cannot skew the audit. Non-canonical but valid spellings (`0500`) are
// accepted and resolve to their numeric value.
function isCanonicalMaxItems(raw) {
  if (raw === null || raw === undefined) return false;
  const str = String(raw);
  return /^\d+$/.test(str) && Number(str) > 0;
}

function resolveMaxItems(raw) {
  return isCanonicalMaxItems(raw) ? Number(String(raw)) : DEFAULT_MAX_ITEMS;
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
//
// Two distinct stop flags: `truncated` means the scan stopped at the
// operator-chosen `--max-items` cap; `incomplete` means it stopped for a
// reason outside operator control (page fetch/parse failure or the
// page-loop bound), so zero-usage findings cannot be trusted.
function collectLabelUsage(
  repo,
  {
    run = ghExec,
    maxItems = DEFAULT_MAX_ITEMS,
    maxPages = DEFAULT_MAX_PAGES,
  } = {},
) {
  const usage = new Map();
  let scanned = 0;
  let truncated = false;
  let incomplete = false;

  for (let page = 1; page <= maxPages; page += 1) {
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
    } catch (err) {
      // A failed page read leaves usage counts understated rather than
      // crashing the audit; log it and flag the scan as incomplete — not
      // truncated, which is reserved for the --max-items cap.
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `label-taxonomy-audit: usage page ${page} fetch failed: ${message}`,
      );
      incomplete = true;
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
    if (page === maxPages && !truncated) {
      // A full final page is no evidence the listing ended; items may
      // exist past the loop bound, which would undercount usage while
      // the audit claims a complete scan.
      incomplete = true;
    }
  }

  return { usage, scanned, truncated, incomplete };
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

// Label names and descriptions are repo-controlled; backticks or line
// breaks in them must not break out of the Markdown code spans written to
// the step summary.
function mdInline(text) {
  return String(text).replace(/[`\r\n]/g, ' ');
}

function renderReport(
  result,
  { scanned, truncated, incomplete, bucketCap = REPORT_BUCKET_CAP } = {},
) {
  const flags =
    (truncated ? ' — truncated at `--max-items`' : '') +
    (incomplete ? ' — scan incomplete: usage counts may be understated' : '');
  // Zero-usage findings are unreliable whenever the scan stopped early:
  // incomplete means it stopped outside operator control, truncated means it
  // stopped at the cap — labels applied only to items past the stop point
  // would look unused. Suppress the bucket in both cases; the body explains.
  const suppressUnused = Boolean(incomplete || truncated);
  const lines = [
    '## Label-taxonomy audit',
    '',
    `Policy labels: **${result.policyCount}** · Repo labels: **${result.repoCount}** · Usage scanned across **${scanned}** issue(s)/PR(s)${flags}`,
    '',
  ];

  const buckets = [
    {
      key: 'orphans',
      title: `Missing from policy (orphans): ${result.missingFromPolicy.length}`,
      entries: result.missingFromPolicy,
      render: (entry) =>
        `- \`${mdInline(entry.name)}\` — ${entry.usage} use(s)`,
    },
    {
      key: 'missingFromRepo',
      title: `Missing from repo: ${result.missingFromRepo.length}`,
      entries: result.missingFromRepo,
      render: (name) => `- \`${mdInline(name)}\``,
    },
    {
      key: 'unused',
      // While the scan stopped early the zero-usage count is unreliable;
      // the body below explains why, so the title must not present the
      // raw count as a real finding.
      title: `Unused policy labels (0 issues/PRs): ${
        suppressUnused
          ? `not assessed (scan ${incomplete ? 'incomplete' : 'truncated'})`
          : result.unused.length
      }`,
      entries: result.unused,
      render: (name) => `- \`${mdInline(name)}\``,
    },
    {
      key: 'drifted',
      title: `Metadata drift vs policy: ${result.drifted.length}`,
      entries: result.drifted,
      render: (entry) => {
        const parts = [];
        if (entry.colorDrift)
          parts.push(
            `color \`${mdInline(entry.repoColor)}\` ≠ \`${mdInline(entry.policyColor)}\``,
          );
        if (entry.descriptionDrift)
          parts.push(
            `description "${mdInline(entry.repoDescription)}" ≠ "${mdInline(entry.policyDescription)}"`,
          );
        return `- \`${mdInline(entry.name)}\` — ${parts.join(' · ')}`;
      },
    },
  ];

  for (const bucket of buckets) {
    lines.push(`### ${bucket.title}`);
    lines.push('');
    if (bucket.key === 'unused' && suppressUnused) {
      lines.push(
        incomplete
          ? 'Scan incomplete — usage counts are understated, so zero-usage labels are not reported.'
          : 'Scan truncated at `--max-items` — labels used only on items past the cap would appear unused, so zero-usage labels are not reported.',
      );
    } else if (bucket.entries.length === 0) {
      lines.push('None. Taxonomy matches policy for this bucket.');
    } else {
      const { shown, overflow } = clipList(bucket.entries, bucketCap);
      for (const entry of shown) lines.push(bucket.render(entry));
      if (overflow > 0) {
        lines.push(`- … and ${overflow} more (not shown in this summary)`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

function annotationText(text) {
  return (
    String(text)
      .replace(/%/g, '%25')
      // A bare CR must be escaped on its own: pairing it with a following
      // LF (`\r?\n`) leaves a lone `\r` able to split the command line.
      .replace(/\r/g, '%0D')
      .replace(/\n/g, '%0A')
  );
}

// Workflow-command properties (title=…) must additionally escape their own
// delimiters, which the message body tolerates verbatim.
function annotationTitle(text) {
  return annotationText(text).replace(/,/g, '%2C').replace(/:/g, '%3A');
}

// stderr on purpose: stdout must stay parseable in `--json` mode, and
// Actions reads workflow commands from both streams.
function emitAnnotations(
  result,
  { incomplete = false, truncated = false } = {},
) {
  const signals = [
    ['missingFromPolicy', result.missingFromPolicy.map((e) => e.name)],
    ['missingFromRepo', result.missingFromRepo],
    // Zero-usage findings are unreliable while the scan is incomplete or
    // truncated at the cap: labels used only past the stop point would
    // look unused.
    ['unused', incomplete || truncated ? [] : result.unused],
    ['drifted', result.drifted.map((e) => e.name)],
  ];
  for (const [bucket, names] of signals) {
    if (names.length === 0) continue;
    const preview = names.slice(0, 10).join(', ');
    const more = names.length > 10 ? ` (+${names.length - 10} more)` : '';
    console.error(
      `::warning title=${annotationTitle('Label taxonomy')}::${annotationText(
        `${bucket} has ${names.length} entr${names.length === 1 ? 'y' : 'ies'}: ${preview}${more}`,
      )}`,
    );
  }
  if (incomplete) {
    console.error(
      `::warning title=${annotationTitle('Label taxonomy')}::${annotationText(
        'scan incomplete: usage counts may be understated; unused bucket suppressed',
      )}`,
    );
  }
  if (truncated) {
    console.error(
      `::warning title=${annotationTitle('Label taxonomy')}::${annotationText(
        'scan truncated at `--max-items`: labels used only past the cap would look unused; unused bucket suppressed',
      )}`,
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
  const maxItemsArg = getArg('--max-items');
  const maxItems = resolveMaxItems(maxItemsArg);
  // Warn only when the value is truly rejected (fell back to the default):
  // a non-canonical but valid spelling such as "0500" resolves to 500 and
  // is applied, so warning there would claim a fallback that never
  // happened.
  if (
    process.argv.includes('--max-items') &&
    !isCanonicalMaxItems(maxItemsArg)
  ) {
    console.error(
      maxItemsArg === null
        ? `warning: --max-items requires a positive integer value; using ${maxItems}`
        : `warning: ignoring invalid --max-items "${maxItemsArg}"; using ${maxItems}`,
    );
  }

  if (!repo) {
    console.error(
      'Error: --repo or GITHUB_REPOSITORY env required. Usage: node label-taxonomy-audit.cjs --repo owner/repo',
    );
    process.exit(1);
  }

  // Observability tool, not a gate: keep the documented exit-0 behavior on
  // runtime failure so the caller's `cat "$summary_file"` still runs under
  // `bash -e`; the error annotation plus failure summary keep it visible.
  try {
    const policyLabels = loadPolicyLabels(policyFile);
    const repoLabels = listRepoLabels();
    const { usage, scanned, truncated, incomplete } = collectLabelUsage(repo, {
      maxItems,
    });
    const result = auditTaxonomy({ policyLabels, repoLabels, usage });

    // One effective unused list, reused by every consumer (report,
    // annotations, status count, JSON): after an incomplete or truncated
    // scan the zero-usage findings are unreliable — labels used only past
    // the stop point would look unused — and must not resurface as real
    // ones in the title, the drift total, or the JSON bucket.
    const reported =
      incomplete || truncated ? { ...result, unused: [] } : result;

    const report = renderReport(reported, {
      scanned,
      truncated,
      incomplete,
    });

    if (summaryFile) {
      fs.writeFileSync(summaryFile, report);
    } else if (!jsonMode) {
      process.stdout.write(`${report}\n`);
    }

    emitAnnotations(reported, { incomplete, truncated });

    const totalDrift =
      reported.missingFromPolicy.length +
      reported.missingFromRepo.length +
      reported.unused.length +
      reported.drifted.length;
    console.error(
      `Label-taxonomy audit: ${totalDrift === 0 ? 'clean' : `${totalDrift} finding(s)`} across ${reported.policyCount} policy / ${reported.repoCount} repo label(s), ${scanned} item(s) scanned${
        truncated ? ' (truncated)' : ''
      }${incomplete ? ' (scan incomplete)' : ''}.`,
    );

    if (jsonMode) {
      console.log(
        JSON.stringify(
          { ...reported, scanned, truncated, incomplete },
          null,
          2,
        ),
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `::error title=${annotationTitle('Label taxonomy')}::${annotationText(
        `audit failed: ${message}`,
      )}`,
    );
    // `--json` consumers read stdout: without an error document they would
    // see an empty stream with exit 0, which parses as a clean audit.
    if (jsonMode) {
      console.log(
        JSON.stringify({ error: message, incomplete: true }, null, 2),
      );
    }
    if (summaryFile) {
      try {
        fs.writeFileSync(
          summaryFile,
          `## Label-taxonomy audit\n\nAudit failed: ${mdInline(message)}\n`,
        );
      } catch {
        // The summary location itself is broken; the annotation above is
        // the remaining signal.
      }
    }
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
  resolveMaxItems,
};
