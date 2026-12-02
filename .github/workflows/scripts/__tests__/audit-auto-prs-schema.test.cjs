/* eslint-disable @typescript-eslint/no-require-imports */
// E2E structural invariant: the audit-auto-prs reporting schema must require
// no_new_pr_reason only when systemic_fix_made is false. An unconditional
// requirement forced runs that DID create a fix PR to emit the key anyway —
// filler prose in practice — polluting the structured report consumed by
// publish-digest and escalate-repeated-fixes. The condition is expressed
// with only the strict keyword subset the fleet's inline schemas rely on
// (anyOf + enum + required); richer conditional forms (if/then/allOf) are
// not used anywhere in the fleet and may be rejected by the validator
// behind run-zai's structured output, so this file pins the subset too.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const WORKFLOW_PATH = path.resolve(__dirname, '../../audit-auto-prs.yml');

function loadSchema() {
  const doc = yaml.load(fs.readFileSync(WORKFLOW_PATH, 'utf8'));
  const step = doc.jobs['audit-auto-prs'].steps.find(
    (s) => s.uses && s.uses.includes('run-zai'),
  );
  assert.ok(step, 'audit-auto-prs.yml must contain the run-zai step');
  const schemaText = step.with['json-schema'];
  assert.equal(
    typeof schemaText,
    'string',
    'run-zai step must declare a json-schema input string',
  );
  assert.doesNotMatch(
    schemaText,
    /[\r\n]/,
    'schema must stay a single-line scalar',
  );
  return { schemaText, schema: JSON.parse(schemaText) };
}

// Minimal evaluator for the keyword subset these inline schemas use. It is
// deliberately not a general JSON Schema implementation: keywords outside
// the subset make it throw (or the subset test below fail) instead of
// silently passing on an unvalidated branch.
function typeOk(type, value) {
  switch (type) {
    case 'object':
      return (
        typeof value === 'object' && value !== null && !Array.isArray(value)
      );
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    default:
      throw new Error(`unsupported type "${type}"`);
  }
}

function validate(node, value, errors) {
  if (node.type !== undefined && !typeOk(node.type, value)) {
    errors.push(`type ${node.type} violated by ${JSON.stringify(value)}`);
    return;
  }
  if (node.enum !== undefined && !node.enum.includes(value)) {
    errors.push(`enum excluded ${JSON.stringify(value)}`);
  }
  // Object/array keywords key off the value's own shape, not off a declared
  // type: the anyOf branches carry no "type" and must still enforce
  // required/properties against the object they are applied to.
  if (Array.isArray(value)) {
    if (node.items !== undefined) {
      for (const item of value) validate(node.items, item, errors);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const key of node.required ?? []) {
      if (!(key in value)) errors.push(`missing required "${key}"`);
    }
    if (node.additionalProperties === false) {
      const allowed = new Set(Object.keys(node.properties ?? {}));
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) errors.push(`additional property "${key}"`);
      }
    }
    for (const [key, sub] of Object.entries(node.properties ?? {})) {
      if (key in value) validate(sub, value[key], errors);
    }
  }
  if (node.anyOf !== undefined) {
    const attempts = node.anyOf.map((branch) => {
      const scratch = [];
      validate(branch, value, scratch);
      return scratch;
    });
    if (!attempts.some((scratch) => scratch.length === 0)) {
      errors.push(
        `no anyOf branch matched: ${attempts
          .map(
            (scratch, index) => `branch ${index + 1} (${scratch.join('; ')})`,
          )
          .join(' | ')}`,
      );
    }
  }
}

function check(schema, report) {
  const errors = [];
  validate(schema, report, errors);
  return errors;
}

function baseReport(overrides) {
  const report = {
    summary: 'audit complete',
    auto_prs_inspected: [
      {
        number: 1243,
        title: 't',
        branch: 'b',
        author: 'a',
        evidence: 'e',
        recommendation: 'r',
      },
    ],
    risk_patterns: [],
    systemic_fix_made: false,
    verification: ['npm run lint'],
    human_disposition: [],
    no_new_pr_reason: 'no systemic pattern warranted a fix',
  };
  return Object.assign(report, overrides);
}

function collectKeywords(node, found) {
  if (Array.isArray(node)) {
    for (const item of node) collectKeywords(item, found);
    return;
  }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      found.add(key);
      collectKeywords(value, found);
    }
  }
}

test('reason requirement is conditional and stays in the fleet keyword subset', () => {
  const { schema } = loadSchema();

  assert.ok(
    !schema.required.includes('no_new_pr_reason'),
    'no_new_pr_reason must not be unconditionally required',
  );
  assert.ok(
    schema.required.includes('systemic_fix_made'),
    'systemic_fix_made must stay unconditionally required',
  );
  assert.equal(
    schema.anyOf.length,
    2,
    'one branch per systemic_fix_made value',
  );

  const found = new Set();
  collectKeywords(schema, found);
  for (const banned of [
    'if',
    'then',
    'else',
    'allOf',
    'oneOf',
    'not',
    'const',
    '$ref',
    '$defs',
  ]) {
    assert.ok(
      !found.has(banned),
      `schema must not use "${banned}" — outside the fleet subset other inline schemas rely on`,
    );
  }
});

test('fix-made reports may omit or blank no_new_pr_reason', () => {
  const { schema } = loadSchema();

  const omitted = baseReport({ systemic_fix_made: true });
  delete omitted.no_new_pr_reason;
  assert.deepEqual(check(schema, omitted), []);

  assert.deepEqual(
    check(
      schema,
      baseReport({ systemic_fix_made: true, no_new_pr_reason: '' }),
    ),
    [],
  );

  assert.deepEqual(
    check(
      schema,
      baseReport({
        systemic_fix_made: true,
        no_new_pr_reason: 'fix PR upserted by the workflow',
      }),
    ),
    [],
  );
});

test('no-fix reports still require a reason', () => {
  const { schema } = loadSchema();

  const omitted = baseReport({ systemic_fix_made: false });
  delete omitted.no_new_pr_reason;
  const errors = check(schema, omitted);
  assert.ok(
    errors.length > 0,
    'omitting the reason on a no-fix report must fail',
  );
  assert.ok(
    errors.some((e) => e.includes('no_new_pr_reason')),
    'the failure must name the missing reason',
  );

  assert.deepEqual(check(schema, baseReport({ systemic_fix_made: false })), []);
});

test('systemic_fix_made itself remains unconditionally required', () => {
  const { schema } = loadSchema();

  const absent = baseReport();
  delete absent.systemic_fix_made;
  const errors = check(schema, absent);
  assert.ok(errors.length > 0, 'omitting systemic_fix_made must fail');
  assert.ok(errors.some((e) => e.includes('systemic_fix_made')));
});
