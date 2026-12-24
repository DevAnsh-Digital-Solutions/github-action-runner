#!/usr/bin/env node
// tests/test_ci-result.mjs
//
// Unit tests for scripts/ci-result.mjs and the gate in
// scripts/check-results.mjs. Run directly:
//   node tests/test_ci-result.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gate, upsertComment } from '../scripts/check-results.mjs';
import { RESULT_MARKER, renderResult, row } from '../scripts/ci-result.mjs';

let failures = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });

const SCRIPT = fileURLToPath(new URL('../scripts/ci-result.mjs', import.meta.url));

// All five checks on, each with the given job result.
const allOn = (result = 'success', over = {}) => ({
  lint: { enabled: true, result },
  tests: { enabled: true, result },
  coverage: { enabled: true, result },
  dependencies: { enabled: true, result },
  secrets: { enabled: true, result },
  ...over,
});
// loadChecks()-shaped data with no parsed files.
const noData = (checks) => Object.fromEntries(Object.entries(checks).map(([k, c]) => [k, { jobResult: c.enabled ? c.result : 'skipped', data: null }]));

// --- gate ---

test('gate: passes when every enabled check succeeded', () => {
  assert.deepEqual(gate({ validate: 'success', checks: allOn() }), { passed: true, problems: [] });
});

test('gate: a failed check blocks and is named', () => {
  const g = gate({ validate: 'success', checks: allOn('success', { lint: { enabled: true, result: 'failure' } }) });
  assert.equal(g.passed, false);
  assert.deepEqual(g.problems.map((p) => p.check), ['lint']);
  assert.match(g.problems[0].text, /failed/);
});

test('gate: a disabled check is ignored, whatever its result', () => {
  const g = gate({ validate: 'success', checks: allOn('success', { coverage: { enabled: false, result: 'skipped' } }) });
  assert.equal(g.passed, true);
});

test('gate: an enabled check that was skipped blocks (it never ran)', () => {
  const checks = allOn('success', {
    tests: { enabled: true, result: 'failure' },
    coverage: { enabled: true, result: 'skipped' },
  });
  const g = gate({ validate: 'success', checks });
  assert.deepEqual(g.problems.map((p) => p.check), ['tests', 'coverage']);
  assert.match(g.problems[1].text, /because Unit tests did not pass/);
});

test('gate: cancelled blocks', () => {
  const g = gate({ validate: 'success', checks: allOn('success', { secrets: { enabled: true, result: 'cancelled' } }) });
  assert.equal(g.passed, false);
  assert.match(g.problems[0].text, /cancelled/);
});

test('gate: a failed validate-inputs blocks even with every check skipped', () => {
  const g = gate({ validate: 'failure', checks: allOn('skipped') });
  assert.equal(g.passed, false);
  assert.equal(g.problems[0].check, 'validate');
});

test('gate: nothing enabled and valid inputs passes', () => {
  const checks = Object.fromEntries(Object.keys(allOn()).map((k) => [k, { enabled: false, result: 'skipped' }]));
  assert.equal(gate({ validate: 'success', checks }).passed, true);
});

test('gate: an empty or unknown result never counts as success', () => {
  const g = gate({ validate: 'success', checks: allOn('success', { lint: { enabled: true, result: '' } }) });
  assert.equal(g.passed, false);
});

// --- row and rendering ---

test('row: turned-off, passing, and blocking rows', () => {
  assert.deepEqual(row({ enabled: false, status: { state: 'skipped', text: '' } }), { state: 'skipped', icon: '➖', text: 'turned off' });
  assert.deepEqual(row({ enabled: true, status: { state: 'warn', text: '2 low' }, hasData: true }), { state: 'warn', icon: '⚠️', text: '2 low' });
  const failingWithData = row({ enabled: true, status: { state: 'fail', text: '4 passed, 1 failed' }, problem: { text: 'failed' }, hasData: true });
  assert.deepEqual(failingWithData, { state: 'fail', icon: '❌', text: '4 passed, 1 failed' });
  // Output looked fine but the job itself failed (e.g. an upload step broke).
  const passDataJobFailed = row({ enabled: true, status: { state: 'pass', text: 'no findings' }, problem: { text: 'failed' }, hasData: true });
  assert.equal(passDataJobFailed.icon, '❌');
  assert.match(passDataJobFailed.text, /no findings — but the job failed/);
  const noFile = row({ enabled: true, status: { state: 'skipped', text: 'not run' }, problem: { text: 'did not run (an earlier job failed)' }, hasData: false });
  assert.deepEqual(noFile, { state: 'fail', icon: '❌', text: 'did not run (an earlier job failed)' });
});

test('renderResult: all passing', () => {
  const checks = allOn();
  const r = renderResult({ validate: 'success', checks, data: noData(checks), meta: { sha: 'abcdef1234' } });
  assert.equal(r.passed, true);
  assert.ok(r.markdown.startsWith(RESULT_MARKER));
  assert.match(r.markdown, /✅ CI Result: all 5 blocking check\(s\) passed/);
  assert.match(r.markdown, /`abcdef1`/);
  assert.match(r.markdown, /AI review is advisory/);
});

test('renderResult: failures counted against enabled checks only', () => {
  const checks = allOn('success', {
    lint: { enabled: true, result: 'failure' },
    secrets: { enabled: false, result: 'skipped' },
  });
  const r = renderResult({ validate: 'success', checks, data: noData(checks) });
  assert.equal(r.passed, false);
  assert.match(r.markdown, /❌ CI Result: 1 of 4 blocking check\(s\) did not pass/);
  assert.match(r.markdown, /\| Secret scan \| ➖ \| turned off \|/);
  assert.match(r.markdown, /\| Lint \| ❌ \|/);
});

test('renderResult: validate-inputs failure explains that nothing ran', () => {
  const checks = allOn('skipped');
  const r = renderResult({ validate: 'failure', checks, data: noData(checks) });
  assert.equal(r.passed, false);
  assert.match(r.markdown, /Validate inputs result: failure/);
});

test('renderResult: no checks turned on', () => {
  const checks = Object.fromEntries(Object.keys(allOn()).map((k) => [k, { enabled: false, result: 'skipped' }]));
  const r = renderResult({ validate: 'success', checks, data: noData(checks) });
  assert.equal(r.passed, true);
  assert.match(r.markdown, /no checks are turned on/);
});

// --- CLI ---

function runCli(env) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-result-'));
  const outFile = join(dir, 'gh-output');
  writeFileSync(outFile, '');
  const base = {
    PATH: process.env.PATH, OUTPUT_DIR: join(dir, 'out'), GITHUB_OUTPUT: outFile, COVERAGE_THRESHOLD: '80', VALIDATE_RESULT: 'success',
    LINT_ENABLED: 'true', LINT_RESULT: 'success',
    UNIT_TEST_ENABLED: 'true', UNIT_TEST_RESULT: 'success',
    COVERAGE_ENABLED: 'true', COVERAGE_RESULT: 'success',
    DEPENDENCY_SCAN_ENABLED: 'true', DEPENDENCY_SCAN_RESULT: 'success',
    SECRET_SCAN_ENABLED: 'true', SECRET_SCAN_RESULT: 'success',
    SAST_ENABLED: 'false', SAST_RESULT: 'skipped',
  };
  const r = spawnSync(process.execPath, [SCRIPT, 'render'], { env: { ...base, ...env(dir) }, encoding: 'utf8' });
  return { ...r, dir, output: readFileSync(outFile, 'utf8') };
}

test('CLI render: writes the table and passed=true, exits 0', () => {
  const r = runCli(() => ({}));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.output, /passed=true/);
  assert.match(readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8'), /all 5 blocking/);
});

test('CLI render: a failure gives passed=false but still exits 0 (the action enforces)', () => {
  const r = runCli(() => ({ UNIT_TEST_RESULT: 'failure', COVERAGE_RESULT: 'skipped' }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.output, /passed=false/);
  assert.match(r.stdout, /::error::Unit tests: failed/);
});

test('CLI render: uses parsed output for detail when present', () => {
  const r = runCli((dir) => {
    const testsDir = join(dir, 'tests');
    mkdirSync(testsDir);
    writeFileSync(join(testsDir, 'pytest-results.xml'), '<testsuite tests="3" failures="1" errors="0" skipped="0"><testcase name="a"/><testcase name="b"/><testcase name="c"><failure message="boom"/></testcase></testsuite>');
    return { UNIT_TEST_RESULT: 'failure', COVERAGE_RESULT: 'skipped', UNIT_TEST_DIR: testsDir };
  });
  const md = readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8');
  assert.match(md, /\| Unit tests \| ❌ \| 2 passed, 1 failed/);
});

test('CLI render: reads a flutter test report (converted to JUnit XML)', () => {
  const r = runCli((dir) => {
    const testsDir = join(dir, 'tests');
    mkdirSync(testsDir);
    writeFileSync(join(testsDir, 'flutter-results.xml'), '<?xml version="1.0" encoding="utf-8"?>\n<testsuites name="flutter test">\n<testsuite name="test/a_test.dart" tests="2" failures="1" errors="0" skipped="0">\n<testcase classname="test/a_test.dart" name="ok" time="0.010" />\n<testcase classname="test/a_test.dart" name="bad" time="0.010"><failure message="Expected: &lt;3&gt;">Expected: &lt;3&gt;</failure></testcase>\n</testsuite>\n</testsuites>\n');
    return { UNIT_TEST_RESULT: 'failure', COVERAGE_RESULT: 'skipped', UNIT_TEST_DIR: testsDir };
  });
  const md = readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8');
  assert.match(md, /\| Unit tests \| ❌ \| 1 passed, 1 failed/);
});

test('CLI render: reads a Unity test report (NUnit converted to JUnit XML)', () => {
  const r = runCli((dir) => {
    const testsDir = join(dir, 'tests');
    mkdirSync(testsDir);
    writeFileSync(join(testsDir, 'unity-results.xml'), '<?xml version="1.0" encoding="utf-8"?>\n<testsuites name="unity test">\n<testsuite name="editmode: Tests.CalcTests" tests="3" failures="0" errors="1" skipped="0">\n<testcase classname="editmode: Tests.CalcTests" name="Add" time="0.010" />\n<testcase classname="editmode: Tests.CalcTests" name="Sub" time="0.010" />\n<testcase classname="editmode: Tests.CalcTests" name="Div" time="0.010"><error message="System.DivideByZeroException">boom</error></testcase>\n</testsuite>\n</testsuites>\n');
    return { UNIT_TEST_RESULT: 'failure', COVERAGE_RESULT: 'skipped', UNIT_TEST_DIR: testsDir };
  });
  const md = readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8');
  assert.match(md, /\| Unit tests \| ❌ \| 2 passed, 1 failed/);
});

test('CLI render: a bad enable flag is a hard error', () => {
  const r = runCli(() => ({ LINT_ENABLED: 'yes' }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /LINT_ENABLED must be 'true' or 'false'/);
});

// --- opt-in checks: format, type check, build, image scan, PR title ---

const summaryFile = (dir, sub, obj) => {
  mkdirSync(join(dir, sub));
  writeFileSync(join(dir, sub, 'check-summary.json'), JSON.stringify(obj));
  return join(dir, sub);
};

test('CLI render: opt-in checks that are off (or unset) get no row', () => {
  const r = runCli(() => ({}));
  const md = readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8');
  for (const title of ['Format', 'Type check', 'Build', 'Image scan', 'PR title']) assert.doesNotMatch(md, new RegExp(`\\| ${title} \\|`));
  assert.match(md, /\| SAST \| ➖ \| turned off \|/); // SAST keeps its row, as before
});

test('CLI render: opt-in checks read check-summary.json and block like any check', () => {
  const r = runCli((dir) => ({
    FORMAT_CHECK_ENABLED: 'true', FORMAT_CHECK_RESULT: 'failure',
    FORMAT_CHECK_DIR: summaryFile(dir, 'fmt', { check: 'format', passed: false, text: "2 file(s) need formatting (prettier). Fix: run 'npx prettier --write .' and commit", total: 2, findings: [{ file: 'src/a.ts' }] }),
    TYPE_CHECK_ENABLED: 'true', TYPE_CHECK_RESULT: 'success',
    TYPE_CHECK_DIR: summaryFile(dir, 'types', { check: 'type-check', passed: true, text: 'mypy: no type errors', total: 0, findings: [] }),
    BUILD_CHECK_ENABLED: 'true', BUILD_CHECK_RESULT: 'failure',
    BUILD_CHECK_DIR: summaryFile(dir, 'build', { check: 'build', passed: false, text: "npm run build failed: 'npm run build' exited with code 2", total: 0, findings: [], detail: 'error TS2304' }),
    PR_TITLE_ENABLED: 'true', PR_TITLE_RESULT: 'success',
    PR_TITLE_DIR: summaryFile(dir, 'title', { check: 'pr-title', passed: true, text: 'valid Conventional Commits title (type: feat)' }),
  }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.output, /passed=false/);
  const md = readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8');
  assert.match(md, /2 of 9 blocking/);
  assert.match(md, /\| Format \| ❌ \| 2 file\(s\) need formatting \(prettier\)/);
  assert.match(md, /\| Type check \| ✅ \| mypy: no type errors \|/);
  assert.match(md, /\| Build \| ❌ \| npm run build failed/);
  assert.match(md, /\| PR title \| ✅ \| valid Conventional Commits title/);
  // Table order: format and types after lint, build after coverage, title last.
  assert.ok(md.indexOf('| Format |') < md.indexOf('| Unit tests |'));
  assert.ok(md.indexOf('| Build |') > md.indexOf('| Coverage |'));
  assert.ok(md.indexOf('| PR title |') > md.indexOf('| SAST |'));
});

test('CLI render: the image scan reads osv-scanner JSON like the dependency scan', () => {
  const r = runCli((dir) => {
    mkdirSync(join(dir, 'img'));
    writeFileSync(join(dir, 'img', 'osv-results.json'), JSON.stringify({ results: [{ source: { path: '/image.tar', type: 'docker' }, packages: [{ package: { name: 'busybox', version: '1.36.1-r2', ecosystem: 'Alpine:v3.19' }, vulnerabilities: [{ id: 'CVE-2023-42363', aliases: [], database_specific: { severity: 'HIGH' } }], groups: [{ ids: ['CVE-2023-42363'], max_severity: '7.5' }] }] }] }));
    return { IMAGE_SCAN_ENABLED: 'true', IMAGE_SCAN_RESULT: 'failure', IMAGE_SCAN_DIR: join(dir, 'img') };
  });
  const md = readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8');
  assert.match(md, /\| Image scan \| ❌ \| 1 vulnerable finding\(s\) in the image: 1 high \|/);
});

test('CLI render: a set opt-in flag must still be true or false', () => {
  const r = runCli(() => ({ BUILD_CHECK_ENABLED: 'yes' }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /BUILD_CHECK_ENABLED must be 'true' or 'false'/);
});

test('gate: format, type check and build are skippable on a docs-only PR; image scan and PR title are not', () => {
  const checks = allOn('success', {
    format: { enabled: true, result: 'skipped' }, types: { enabled: true, result: 'skipped' }, build: { enabled: true, result: 'skipped' },
    image: { enabled: true, result: 'skipped' }, title: { enabled: true, result: 'skipped' },
  });
  const g = gate({ validate: 'success', checks, unneeded: true });
  assert.deepEqual(g.problems.map((p) => p.check), ['image', 'title']);
});

// --- skip unchanged (enable_skip_unchanged) ---

const docsOnly = () => allOn('success', {
  lint: { enabled: true, result: 'skipped' },
  tests: { enabled: true, result: 'skipped' },
  coverage: { enabled: true, result: 'skipped' },
});

test('gate: lint/tests/coverage skipped as not needed do not block', () => {
  assert.equal(gate({ validate: 'success', checks: docsOnly(), unneeded: true }).passed, true);
  // Without the flag the same skips are a real problem.
  assert.equal(gate({ validate: 'success', checks: docsOnly() }).passed, false);
});

test('gate: the scans are never "not needed"', () => {
  const checks = allOn('skipped', { secrets: { enabled: true, result: 'skipped' } });
  const g = gate({ validate: 'success', checks, unneeded: true });
  assert.deepEqual(g.problems.map((p) => p.check), ['dependencies', 'secrets']);
});

test('gate: a check that ran anyway is judged by its result', () => {
  const g = gate({ validate: 'success', checks: allOn('success', { lint: { enabled: true, result: 'failure' } }), unneeded: true });
  assert.deepEqual(g.problems.map((p) => p.check), ['lint']);
});

test('renderResult: docs-only PR shows ⏭️ rows and a passing heading', () => {
  const checks = docsOnly();
  const { markdown, passed } = renderResult({ validate: 'success', checks, data: noData(checks), unneeded: true });
  assert.equal(passed, true);
  assert.match(markdown, /## ✅ CI Result: 2 blocking check\(s\) passed, 3 not needed/);
  assert.match(markdown, /\| Coverage \| ⏭️ \| not needed: only skip-listed files changed/);
});

test('CLI render: SKIPPED_UNCHANGED=true passes a docs-only run', () => {
  const r = runCli(() => ({ LINT_RESULT: 'skipped', UNIT_TEST_RESULT: 'skipped', COVERAGE_RESULT: 'skipped', SKIPPED_UNCHANGED: 'true' }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.output, /passed=true/);
});

test('CLI render: a bad SKIPPED_UNCHANGED is a hard error', () => {
  const r = runCli(() => ({ SKIPPED_UNCHANGED: 'yes' }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SKIPPED_UNCHANGED must be/);
});

// --- SAST (enable_sast) ---

// The five checks above plus SAST, with the given SAST job result.
const withSast = (sastResult, over = {}) => allOn('success', { sast: { enabled: true, result: sastResult }, ...over });
const sastFile = JSON.stringify({
  total: 3,
  counts: { ERROR: 1, WARNING: 1, INFO: 1 },
  findings: [
    { severity: 'ERROR', rule: 'python.lang.security.audit.subprocess-shell-true.subprocess-shell-true', file: 'app.py', line: 5 },
    { severity: 'WARNING', rule: 'python.lang.security.insecure-hash-algorithms-md5.insecure-hash-algorithm-md5', file: 'app.py', line: 8 },
    { severity: 'INFO', rule: 'x.y', file: 'b.py', line: null },
  ],
});

test('gate: a failed SAST job blocks and is named', () => {
  const g = gate({ validate: 'success', checks: withSast('failure') });
  assert.equal(g.passed, false);
  assert.deepEqual(g.problems.map((p) => p.check), ['sast']);
});

test('gate: SAST that passed with advisory findings does not block', () => {
  assert.equal(gate({ validate: 'success', checks: withSast('success') }).passed, true);
});

test('gate: SAST is never "not needed" on a docs-only PR', () => {
  const g = gate({ validate: 'success', checks: withSast('skipped', { lint: { enabled: true, result: 'skipped' }, tests: { enabled: true, result: 'skipped' }, coverage: { enabled: true, result: 'skipped' } }), unneeded: true });
  assert.deepEqual(g.problems.map((p) => p.check), ['sast']);
});

test('gate: SAST turned off is ignored', () => {
  assert.equal(gate({ validate: 'success', checks: withSast('skipped', { sast: { enabled: false, result: 'skipped' } }) }).passed, true);
});

test('renderResult: SAST off shows a turned-off row, on counts it among the blocking checks', () => {
  const off = renderResult({ validate: 'success', checks: allOn(), data: noData(allOn()) });
  assert.match(off.markdown, /\| SAST \| ➖ \| turned off \|/);
  assert.match(off.markdown, /all 5 blocking check/);
  const on = renderResult({ validate: 'success', checks: withSast('success'), data: noData(withSast('success')) });
  assert.match(on.markdown, /all 6 blocking check/);
});

test('CLI render: SAST findings below the blocking level show as ⚠️ and still pass', () => {
  const r = runCli((dir) => {
    const sastDir = join(dir, 'sast');
    mkdirSync(sastDir);
    writeFileSync(join(sastDir, 'sast-findings.json'), sastFile);
    return { SAST_ENABLED: 'true', SAST_RESULT: 'success', SAST_DIR: sastDir };
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.output, /passed=true/);
  const md = readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8');
  assert.match(md, /\| SAST \| ⚠️ \| 3 finding\(s\): 1 error, 1 warning, 1 info \|/);
  // Rule names, messages and code never appear in the table.
  assert.doesNotMatch(md, /subprocess/);
});

test('CLI render: a failed SAST job blocks and keeps the finding counts', () => {
  const r = runCli((dir) => {
    const sastDir = join(dir, 'sast');
    mkdirSync(sastDir);
    writeFileSync(join(sastDir, 'sast-findings.json'), sastFile);
    return { SAST_ENABLED: 'true', SAST_RESULT: 'failure', SAST_DIR: sastDir };
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.output, /passed=false/);
  assert.match(r.stdout, /::error::SAST: failed/);
  assert.match(readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8'), /\| SAST \| ❌ \| 3 finding\(s\): 1 error/);
});

test('CLI render: SAST on but no output file says so and does not flip a passing job', () => {
  const r = runCli(() => ({ SAST_ENABLED: 'true', SAST_RESULT: 'success', SAST_DIR: '/nonexistent' }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.output, /passed=true/);
  assert.match(readFileSync(join(r.dir, 'out', 'ci-result.md'), 'utf8'), /\| SAST \| ⚠️ \| no output available/);
});

test('CLI render: a garbled SAST file is a warning, not a result', () => {
  const r = runCli((dir) => {
    const sastDir = join(dir, 'sast');
    mkdirSync(sastDir);
    writeFileSync(join(sastDir, 'sast-findings.json'), '{"nope":true}');
    return { SAST_ENABLED: 'true', SAST_RESULT: 'success', SAST_DIR: sastDir };
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning::sast: could not parse sast-findings.json/);
  assert.match(r.output, /passed=true/);
});

test('CLI render: a bad SAST_ENABLED is a hard error', () => {
  const r = runCli(() => ({ SAST_ENABLED: 'maybe' }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SAST_ENABLED must be 'true' or 'false'/);
});

// --- comment marker ---

test('upsertComment: requires a marker and only edits its own marked comment', async () => {
  await assert.rejects(upsertComment('x', { repo: 'o/r', prNumber: '1', token: 't' }), /marker/);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.method);
    const body = init.method === 'GET'
      ? [{ id: 3, body: '<!-- central-ci-llm-review -->', user: { login: 'github-actions[bot]' } }]
      : { id: 8 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  // The AI review's comment must not be overwritten by the CI Result one.
  const r = await upsertComment(`${RESULT_MARKER}\nx`, { marker: RESULT_MARKER, repo: 'o/r', prNumber: '1', token: 't', fetchImpl });
  assert.equal(r.action, 'created');
  assert.deepEqual(calls, ['GET', 'POST']);
});

for (const { name, fn } of queue) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL: ${name}`);
    console.log(`  ${err.message}`);
  }
}

if (failures > 0) {
  console.log(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log(`\nAll ${queue.length} tests passed`);
