#!/usr/bin/env node
// tests/test_llm-review.mjs
//
// Unit tests for scripts/llm-review.mjs. Run directly:
//   node tests/test_llm-review.mjs

import assert from 'node:assert/strict';
import {
  MARKER,
  summarizeLint,
  parseTestJson,
  summarizeTests,
  perFileCoverage,
  summarizeCoverage,
  globToRegExp,
  splitDiff,
  prepareDiff,
  buildPrompt,
  validatePrNotes,
  extractJson,
  validateReview,
  sanitize,
  summarizeDependencies,
  summarizeSecrets,
  summarizeSast,
  checkStatuses,
  verdict,
  renderMarkdown,
  postComment,
  onlyExcludedFiles,
  renderNothingToReview,
  redactSecrets,
  sameFile,
  secretScanUnavailable,
  ticketLine,
  ticketForModel,
  validateCriteria,
  publicReview,
} from '../scripts/llm-review.mjs';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let failures = 0;
const queue = [];

function test(name, fn) {
  queue.push({ name, fn });
}

// --- fixtures ---

const SARIF = JSON.stringify({
  version: '2.1.0',
  runs: [{
    results: [
      { ruleId: 'no-console', level: 'warning', message: { text: 'Unexpected console statement.' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 3 } } }] },
      { ruleId: 'no-unused-vars', level: 'error', message: { text: "'x' is assigned a value but never used." }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' }, region: { startLine: 9 } } }] },
    ],
  }],
});

const JEST = JSON.stringify({
  numTotalTests: 3, numPassedTests: 1, numFailedTests: 1, numPendingTests: 1, numTodoTests: 0,
  testResults: [
    { name: '/w/tests/a.test.ts', status: 'failed', assertionResults: [
      { fullName: 'add adds', status: 'passed', failureMessages: [] },
      { fullName: 'add subtracts', status: 'failed', failureMessages: ['\u001b[31mExpected: 1\nReceived: 2\u001b[39m'] },
    ] },
    { name: '/w/tests/broken.test.ts', status: 'failed', message: 'Cannot find module ./x', assertionResults: [] },
  ],
});

const JUNIT = '<?xml version="1.0"?><testsuites><testsuite name="pytest" errors="0" failures="1" skipped="0" tests="2"><testcase classname="tests.test_a" name="test_ok" time="0.01"/><testcase classname="tests.test_a" name="test_bad" time="0.01"><failure message="assert 1 == 2">trace</failure></testcase></testsuite></testsuites>';

const LCOV = 'TN:\nSF:/w/src/a.ts\nLF:10\nLH:2\nend_of_record\nSF:/w/src/b.ts\nLF:10\nLH:10\nend_of_record\nSF:/w/src/c.ts\nLF:4\nLH:3\nend_of_record\n';

const COBERTURA = '<?xml version="1.0"?><coverage line-rate="0.5" lines-valid="10" lines-covered="5" branches-valid="0" branches-covered="0"><packages><package><classes><class name="a" filename="src/a.py" line-rate="0.25"/><class name="b" filename="src/b.py" line-rate="1"/></classes></package></packages></coverage>';

const JSON_SUMMARY = JSON.stringify({
  total: { lines: { total: 10, covered: 5, pct: 50 }, branches: { total: 0, covered: 0 }, functions: { total: 2, covered: 1 } },
  '/w/src/a.ts': { lines: { total: 10, covered: 2, pct: 20 } },
  '/w/src/b.ts': { lines: { total: 10, covered: 10, pct: 100 } },
});

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1..2 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  '+console.log(1);',
  'diff --git a/package-lock.json b/package-lock.json',
  '--- a/package-lock.json',
  '+++ b/package-lock.json',
  '+lots of lock noise',
  'diff --git a/src/new file.ts b/src/new file.ts',
  '+++ b/src/new file.ts',
  '+export const y = 1;',
].join('\n');

const good = (over = {}) => ({
  summary: 'Overall fine.',
  sections: {
    lint: { assessment: 'Two lint findings.', items: [{ severity: 'medium', file: 'src/a.ts', line: 3, title: 'Remove console.log', detail: 'Leaks debug output.', fix: 'Delete the line.' }] },
    tests: { assessment: 'All pass.', items: [] },
    coverage: { assessment: 'Low.', items: [] },
    code: { assessment: 'Fine.', items: [] },
    ...over,
  },
});

// --- check summaries ---

test('summarizeLint: counts, sorts errors first, keeps rule/file/line', () => {
  const r = summarizeLint(SARIF, { workspace: '/w' });
  assert.equal(r.total, 2);
  assert.equal(r.errors, 1);
  assert.equal(r.warnings, 1);
  assert.equal(r.findings[0].rule, 'no-unused-vars');
  assert.equal(r.findings[0].file, 'src/b.ts');
  assert.equal(r.findings[0].line, 9);
});

test('summarizeLint: caps the findings handed to the model but keeps the total', () => {
  const r = summarizeLint(SARIF, { workspace: '/w', maxItems: 1 });
  assert.equal(r.findings.length, 1);
  assert.equal(r.total, 2);
});

test('parseTestJson: totals, failing test names, ANSI stripped, failed suite with no cases', () => {
  const r = parseTestJson(JSON.parse(JEST));
  assert.deepEqual([r.total, r.passed, r.failed, r.skipped], [3, 1, 1, 1]);
  assert.equal(r.failures.length, 2);
  assert.equal(r.failures[0].name, 'add subtracts');
  assert.ok(!r.failures[0].message.includes('\u001b'));
  assert.equal(r.failures[1].name, '/w/tests/broken.test.ts');
  assert.match(r.failures[1].message, /Cannot find module/);
  assert.throws(() => parseTestJson({}), /Jest\/Vitest/);
});

test('summarizeTests: picks the parser from the file name', () => {
  assert.equal(summarizeTests(JEST, 'jest-results.json').failed, 1);
  const j = summarizeTests(JUNIT, 'pytest-results.xml');
  assert.equal(j.failed, 1);
  assert.equal(j.failures[0].name, 'tests.test_a.test_bad');
});

test('perFileCoverage: reads lcov, json-summary and cobertura', () => {
  assert.deepEqual(perFileCoverage(LCOV).map((f) => [f.file, f.pct]), [['/w/src/a.ts', 20], ['/w/src/b.ts', 100], ['/w/src/c.ts', 75]]);
  assert.deepEqual(perFileCoverage(JSON_SUMMARY).map((f) => [f.file, f.pct]), [['/w/src/a.ts', 20], ['/w/src/b.ts', 100]]);
  assert.deepEqual(perFileCoverage(COBERTURA).map((f) => [f.file, f.pct]), [['src/a.py', 25], ['src/b.py', 100]]);
  assert.deepEqual(perFileCoverage('garbage'), []);
});

test('summarizeCoverage: absolute lcov paths become repo-relative against the workspace', () => {
  const r = summarizeCoverage(LCOV, 80, { workspace: '/w' });
  assert.deepEqual(r.lowFiles.map((f) => f.file), ['src/a.ts', 'src/c.ts']);
});

test('summarizeCoverage: threshold verdict plus lowest files, preferring the PR\'s own files', () => {
  const r = summarizeCoverage(LCOV, 80, { changedFiles: ['src/c.ts'] });
  assert.equal(r.lines.pct, 62.5);
  assert.equal(r.passed, false);
  assert.deepEqual(r.lowFiles.map((f) => f.file), ['/w/src/c.ts']);
  assert.equal(r.lowFilesAreChangedOnly, true);
  const all = summarizeCoverage(LCOV, 80, { changedFiles: ['unrelated.ts'] });
  assert.deepEqual(all.lowFiles.map((f) => f.file), ['/w/src/a.ts', '/w/src/c.ts']); // 100% file excluded
  assert.equal(all.lowFilesAreChangedOnly, false);
  assert.equal(summarizeCoverage(COBERTURA, 40).passed, true);
});

// --- diff ---

test('globToRegExp: bare names match at any depth, ** crosses directories', () => {
  assert.ok(globToRegExp('package-lock.json').test('package-lock.json'));
  assert.ok(globToRegExp('package-lock.json').test('web/package-lock.json'));
  assert.ok(globToRegExp('*.min.js').test('static/app.min.js'));
  assert.ok(globToRegExp('dist/**').test('dist/a/b.js'));
  assert.ok(!globToRegExp('dist/**').test('src/dist/a.js'));
  assert.ok(globToRegExp('**/dist/**').test('src/dist/a.js'));
  assert.ok(!globToRegExp('*.js').test('a.json'));
});

test('splitDiff: one section per file, including names with spaces', () => {
  const s = splitDiff(DIFF);
  assert.deepEqual(s.map((x) => x.file), ['src/a.ts', 'package-lock.json', 'src/new file.ts']);
  assert.ok(s[0].text.includes('+console.log(1);'));
});

test('prepareDiff: excludes lockfiles and reports them', () => {
  const d = prepareDiff(DIFF, { excludeGlobs: ['package-lock.json'], maxBytes: 100000 });
  assert.deepEqual(d.includedFiles, ['src/a.ts', 'src/new file.ts']);
  assert.deepEqual(d.excludedFiles, ['package-lock.json']);
  assert.equal(d.truncated, false);
  assert.ok(!d.text.includes('lock noise'));
  assert.equal(d.files.length, 3);
});

test('prepareDiff: respects the byte budget, cutting one section and omitting the rest', () => {
  const big = `diff --git a/big.ts b/big.ts\n${'+x\n'.repeat(5000)}\ndiff --git a/other.ts b/other.ts\n+y`;
  const d = prepareDiff(big, { excludeGlobs: [], maxBytes: 4096 });
  assert.equal(d.truncated, true);
  assert.deepEqual(d.includedFiles, ['big.ts']);
  assert.deepEqual(d.omittedFiles, ['other.ts']);
  assert.ok(d.text.includes('size limit'));
  assert.ok(Buffer.byteLength(d.text) < 4096 + 200);
});

// --- prompt ---

test('buildPrompt: fences untrusted data in a nonce boundary and carries the schema', () => {
  const diff = prepareDiff(DIFF, { excludeGlobs: [], maxBytes: 100000 });
  const p = buildPrompt({ language: 'ts', checks: { lint: { jobResult: 'failure' } }, diff, maxFindings: 7, nonce: 'abc123' });
  assert.ok(p.system.includes('UNTRUSTED-abc123'));
  assert.ok(p.system.includes('At most 7 items'));
  assert.ok(p.system.includes('untrusted data'));
  assert.match(p.user, /<<<BEGIN UNTRUSTED-abc123[\s\S]*console\.log[\s\S]*<<<END UNTRUSTED-abc123/);
  assert.ok(!p.system.includes('console.log')); // diff content never lands in the system prompt
});

// --- reply parsing ---

test('extractJson: plain, fenced, and surrounded by prose', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Here you go: {"a":{"b":2}} hope it helps'), { a: { b: 2 } });
  assert.throws(() => extractJson('no json here'), /no JSON object/);
});

test('validateReview: normalizes items, drops untitled ones, coerces bad severity', () => {
  const r = validateReview(good({ code: { assessment: 'x', items: [{ severity: 'catastrophic', title: 'Odd severity' }, { severity: 'high', detail: 'no title' }, 'junk'] } }), { maxFindings: 10 });
  assert.equal(r.sections.code.items.length, 1);
  assert.equal(r.sections.code.items[0].severity, 'info');
  assert.equal(r.sections.lint.items[0].line, 3);
});

test('validateReview: keeps the most severe items when over the cap', () => {
  const items = [
    { severity: 'low', title: 'l' },
    { severity: 'high', title: 'h' },
    { severity: 'medium', title: 'm' },
  ];
  const r = validateReview(good({ code: { assessment: '', items } }), { maxFindings: 2 });
  const kept = ['lint', 'tests', 'coverage', 'code'].flatMap((k) => r.sections[k].items.map((i) => i.title));
  assert.equal(kept.length, 2);
  assert.ok(kept.includes('h'));
  assert.ok(!kept.includes('l'));
});

test('validateReview: rejects a reply that is not a review', () => {
  assert.throws(() => validateReview({ summary: 'x' }, { maxFindings: 5 }), /sections/);
  assert.throws(() => validateReview([], { maxFindings: 5 }), /sections/);
});

// --- sanitizing and rendering ---

test('sanitize: escapes HTML, defuses @mentions, drops link and image targets', () => {
  assert.equal(sanitize('<img src=x onerror=1>'), '&lt;img src=x onerror=1&gt;');
  assert.ok(!sanitize('ping @octocat now').includes('@octocat'));
  assert.equal(sanitize('see [docs](http://evil.example/?q=secret)'), 'see docs');
  assert.equal(sanitize('![x](http://evil.example/p.png?d=secret)'), 'x');
  assert.equal(sanitize('a[0] is fine'), 'a[0] is fine');
});

const checksFixture = (over = {}) => ({
  lint: { jobResult: 'failure', data: summarizeLint(SARIF, { workspace: '/w' }) },
  tests: { jobResult: 'success', data: summarizeTests(JEST.replace('"numFailedTests":1', '"numFailedTests":0'), 'jest-results.json') },
  coverage: { jobResult: 'success', data: summarizeCoverage(LCOV, 50, { changedFiles: ['src/a.ts'] }) },
  ...over,
});
const diffFixture = () => prepareDiff(DIFF, { excludeGlobs: ['package-lock.json'], maxBytes: 100000 });
const meta = { sha: 'abcdef1234567', model: 'gpt-x', provider: 'openai-compatible', repo: 'o/r', serverUrl: 'https://github.com' };

test('checkStatuses: derived from real outputs, including skipped and missing data', () => {
  const s = checkStatuses(checksFixture({
    tests: { jobResult: 'skipped', data: null },
    coverage: { jobResult: 'failure', data: null },
  }));
  assert.equal(s.lint.state, 'fail');
  assert.equal(s.tests.state, 'skipped');
  assert.equal(s.coverage.state, 'fail');
  assert.match(s.coverage.text, /no output available/);
  const pass = checkStatuses(checksFixture({ lint: { jobResult: 'success', data: { total: 0, errors: 0, warnings: 0, findings: [] } } }));
  assert.equal(pass.lint.state, 'pass');
  assert.equal(pass.coverage.state, 'pass'); // 62.5% >= 50%
});

test('verdict: a failing check or a high item means needs changes; clean means looks good', () => {
  const review = validateReview(good(), { maxFindings: 10 });
  const failing = verdict(checkStatuses(checksFixture()), review);
  assert.equal(failing.text, 'Needs changes');
  const clean = checksFixture({ lint: { jobResult: 'success', data: { total: 0, errors: 0, warnings: 0, findings: [] } } });
  const empty = validateReview(good({ lint: { assessment: '', items: [] } }), { maxFindings: 10 });
  assert.equal(verdict(checkStatuses(clean), empty).text, 'Looks good');
  const withHigh = validateReview(good({ code: { assessment: '', items: [{ severity: 'high', title: 'Bug' }] } }), { maxFindings: 10 });
  assert.equal(verdict(checkStatuses(clean), withHigh).text, 'Needs changes');
});

test('renderMarkdown: marker, status table, numbered sections, checkboxes, linked file refs', () => {
  const review = validateReview(good({ code: { assessment: 'Check this.', items: [{ severity: 'high', file: 'src/a.ts', line: 1, title: 'Null deref', detail: 'x may be null.', fix: 'Guard it.' }] } }), { maxFindings: 10 });
  const md = renderMarkdown({ review, checks: checksFixture(), diff: diffFixture(), meta });
  assert.ok(md.startsWith(MARKER));
  assert.match(md, /\| Lint \| ❌ \|/);
  assert.match(md, /\| Unit tests \| ✅ \|/);
  assert.match(md, /### 1\. Lint/);
  assert.match(md, /### 4\. Security/);
  assert.match(md, /### 5\. Code review/);
  assert.match(md, /- \[ \] 🔴 \*\*High\*\* · \[`src\/a\.ts:1`\]\(https:\/\/github\.com\/o\/r\/blob\/abcdef1234567\/src\/a\.ts#L1\) — Null deref/);
  assert.match(md, /💡 \*\*Fix:\*\* Guard it\./);
  assert.match(md, /Nothing to flag/); // the tests section has no items
  assert.match(md, /Commit `abcdef1`/);
  assert.match(md, /Lowest-covered files changed in this PR|Lowest-covered files/);
  assert.match(md, /Verdict: ❌ Needs changes/);
});

test('renderMarkdown: a file the diff does not contain is not linked (no fabricated references)', () => {
  const review = validateReview(good({ code: { assessment: '', items: [{ severity: 'low', file: 'src/ghost.ts', line: 4, title: 'Made up' }] } }), { maxFindings: 10 });
  const md = renderMarkdown({ review, checks: checksFixture(), diff: diffFixture(), meta });
  assert.ok(!md.includes('ghost.ts'));
  assert.ok(md.includes('Made up'));
});

test('renderMarkdown: model text cannot inject HTML, mentions or links', () => {
  const review = validateReview(good({ code: { assessment: '<script>alert(1)</script>', items: [{ severity: 'low', title: 'cc @everyone [click](http://evil.example)', detail: '<b>x</b>' }] } }), { maxFindings: 10 });
  const md = renderMarkdown({ review, checks: checksFixture(), diff: diffFixture(), meta });
  assert.ok(!md.includes('<script>'));
  assert.ok(!md.includes('<b>'));
  assert.ok(!md.includes('@everyone'));
  assert.ok(!md.includes('evil.example'));
});

test('renderMarkdown: states missing check output and truncation honestly', () => {
  const diff = prepareDiff(`diff --git a/big.ts b/big.ts\n${'+x\n'.repeat(5000)}\ndiff --git a/o.ts b/o.ts\n+y`, { excludeGlobs: [], maxBytes: 4096 });
  const md = renderMarkdown({
    review: validateReview(good(), { maxFindings: 5 }),
    checks: checksFixture({ coverage: { jobResult: 'failure', data: null } }),
    diff,
    meta,
  });
  assert.match(md, /no output available \(job result: failure\)/);
  assert.match(md, /omitted \/ cut for size/);
});

test('renderMarkdown: stays under the GitHub comment limit', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ severity: 'low', title: `t${i}`, detail: 'd'.repeat(1200), fix: 'f'.repeat(800) }));
  const review = validateReview(good({ code: { assessment: '', items } }), { maxFindings: 40 });
  assert.ok(renderMarkdown({ review, checks: checksFixture(), diff: diffFixture(), meta }).length < 65000);
});

// --- dependency and secret scans ---

const OSV = JSON.stringify({
  results: [{
    packages: [{
      package: { name: 'urllib3', version: '1.26.4', ecosystem: 'PyPI' },
      vulnerabilities: [{
        id: 'GHSA-q2q7-5pp4-w6pg', aliases: ['CVE-2021-33503'], database_specific: { severity: 'HIGH' },
        affected: [{ package: { name: 'urllib3', ecosystem: 'PyPI' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '1.26.5' }] }] }],
      }],
    }],
  }],
});

const GITLEAKS_SARIF = JSON.stringify({
  version: '2.1.0',
  runs: [{
    results: [{
      ruleId: 'aws-access-token',
      level: 'error',
      message: { text: 'aws-access-token has detected secret for file src/ci_fixture/settings.py: AKIAREDACTEDVALUE' },
      locations: [{ physicalLocation: { artifactLocation: { uri: 'src/ci_fixture/settings.py' }, region: { startLine: 7 } } }],
    }],
  }],
});

const cleanChecks = () => checksFixture({ lint: { jobResult: 'success', data: { total: 0, errors: 0, warnings: 0, findings: [] } } });

test('summarizeDependencies: package, installed, advisory, fix, counts', () => {
  const d = summarizeDependencies(OSV);
  assert.equal(d.total, 1);
  assert.equal(d.counts.HIGH, 1);
  assert.deepEqual(d.findings[0], { severity: 'HIGH', package: 'urllib3', installed: '1.26.4', advisory: 'GHSA-q2q7-5pp4-w6pg', fixedIn: '1.26.5' });
  assert.equal(summarizeDependencies('{"results":[]}').total, 0);
});

test('summarizeSecrets: rule, file and line only — the message (which can describe the match) is dropped', () => {
  const s = summarizeSecrets(GITLEAKS_SARIF, { workspace: '/w' });
  assert.equal(s.total, 1);
  assert.deepEqual(s.findings[0], { rule: 'aws-access-token', file: 'src/ci_fixture/settings.py', line: 7 });
  assert.ok(!JSON.stringify(s).includes('AKIA'));
});

test('checkStatuses: dependency and secret scans get their own rows', () => {
  const s = checkStatuses(checksFixture({
    dependencies: { jobResult: 'failure', data: summarizeDependencies(OSV) },
    secrets: { jobResult: 'failure', data: summarizeSecrets(GITLEAKS_SARIF) },
  }));
  assert.equal(s.dependencies.state, 'fail');
  assert.match(s.dependencies.text, /1 vulnerable finding\(s\): 1 high/);
  assert.equal(s.secrets.state, 'fail');
  assert.match(s.secrets.text, /1 possible secret\(s\) found \(values hidden\)/);
  const below = checkStatuses(checksFixture({ dependencies: { jobResult: 'success', data: summarizeDependencies(OSV) } }));
  assert.equal(below.dependencies.state, 'warn'); // findings under the threshold don't fail the job
  const none = checkStatuses(checksFixture());
  assert.equal(none.dependencies.state, 'skipped');
  assert.equal(none.secrets.state, 'skipped');
});

test('verdict: a failed secret scan means "Needs changes" even when the model lists nothing (PR #14 case)', () => {
  const empty = validateReview(good({ lint: { assessment: '', items: [] } }), { maxFindings: 10 });
  const checks = cleanChecks();
  checks.secrets = { jobResult: 'failure', data: summarizeSecrets(GITLEAKS_SARIF) };
  assert.equal(verdict(checkStatuses(checks), empty).text, 'Needs changes');
  assert.equal(verdict(checkStatuses(cleanChecks()), empty).text, 'Looks good');
});

test('renderMarkdown: a failed check with no AI points never shows "Nothing to flag"', () => {
  const checks = cleanChecks();
  checks.secrets = { jobResult: 'failure', data: summarizeSecrets(GITLEAKS_SARIF) };
  checks.dependencies = { jobResult: 'failure', data: summarizeDependencies(OSV) };
  const review = validateReview(good({ lint: { assessment: '', items: [] } }), { maxFindings: 10 });
  const md = renderMarkdown({ review, checks, diff: diffFixture(), meta });
  assert.match(md, /\| Dependency scan \| ❌ \|/);
  assert.match(md, /\| Secret scan \| ❌ \|/);
  assert.match(md, /### 4\. Security[\s\S]*❌ Dependency scan and Secret scan failed, but the AI listed no points/);
  assert.match(md, /### 1\. Lint\n\n✅ Nothing to flag\./); // lint really passed
  assert.match(md, /Verdict: ❌ Needs changes/);
});

test('renderMarkdown: security items link to files the secret scan reported', () => {
  const checks = cleanChecks();
  checks.secrets = { jobResult: 'failure', data: summarizeSecrets(GITLEAKS_SARIF) };
  const review = validateReview(good({ security: { assessment: 'A credential is committed.', items: [{ severity: 'high', file: 'src/ci_fixture/settings.py', line: 7, title: 'AWS key committed', fix: 'Remove and rotate.' }] } }), { maxFindings: 10 });
  const md = renderMarkdown({ review, checks, diff: diffFixture(), meta });
  assert.match(md, /- \[ \] 🔴 \*\*High\*\* · \[`src\/ci_fixture\/settings\.py:7`\]/);
});

const SAST_FINDINGS = JSON.stringify({
  total: 2,
  counts: { ERROR: 1, WARNING: 1, INFO: 0 },
  findings: [
    { severity: 'ERROR', rule: 'python.lang.security.audit.subprocess-shell-true.subprocess-shell-true', file: 'src/ci_fixture/settings.py', line: 5 },
    { severity: 'WARNING', rule: 'python.lang.security.insecure-hash-algorithms-md5.insecure-hash-algorithm-md5', file: 'src/ci_fixture/settings.py', line: 8 },
  ],
});

test('checkStatuses: SAST gets its own row, and findings below the blocking level only warn', () => {
  const failed = checkStatuses(checksFixture({ sast: { jobResult: 'failure', data: summarizeSast(SAST_FINDINGS) } }));
  assert.equal(failed.sast.state, 'fail');
  assert.match(failed.sast.text, /2 finding\(s\): 1 error, 1 warning/);
  const below = checkStatuses(checksFixture({ sast: { jobResult: 'success', data: summarizeSast(SAST_FINDINGS) } }));
  assert.equal(below.sast.state, 'warn');
  assert.equal(checkStatuses(checksFixture()).sast.state, 'skipped');
});

test('renderMarkdown: a failed SAST scan with no AI points is explained in the security section and the verdict', () => {
  const checks = cleanChecks();
  checks.sast = { jobResult: 'failure', data: summarizeSast(SAST_FINDINGS) };
  const review = validateReview(good({ lint: { assessment: '', items: [] } }), { maxFindings: 10 });
  const md = renderMarkdown({ review, checks, diff: diffFixture(), meta, enabled: { ...ON, sast: true } });
  assert.match(md, /\| SAST \| ❌ \| 2 finding\(s\): 1 error, 1 warning \|/);
  assert.match(md, /### 4\. Security \(dependencies, secrets and code scan\)[\s\S]*❌ SAST failed, but the AI listed no points/);
  assert.match(md, /Verdict: ❌ Needs changes/);
});

test('renderMarkdown: SAST off reads "turned off" and never counts against the verdict', () => {
  const md = renderMarkdown({ review: emptyReview(), checks: cleanChecks(), diff: diffFixture(), meta, enabled: ON });
  assert.match(md, /\| SAST \| ➖ \| turned off \|/);
  assert.doesNotMatch(md, /Needs changes/);
});

test('renderMarkdown: security items link to files the SAST scan reported', () => {
  const checks = cleanChecks();
  checks.sast = { jobResult: 'failure', data: summarizeSast(SAST_FINDINGS) };
  const review = validateReview(good({ security: { assessment: 'A shell call.', items: [{ severity: 'high', file: 'src/ci_fixture/settings.py', line: 5, title: 'shell=True', fix: 'Pass a list.' }] } }), { maxFindings: 10 });
  const md = renderMarkdown({ review, checks, diff: diffFixture(), meta });
  assert.match(md, /- \[ \] 🔴 \*\*High\*\* · \[`src\/ci_fixture\/settings\.py:5`\]/);
});

test('buildPrompt: SAST findings are explained from rule names, with the scanner\'s severity mapping', () => {
  const diff = prepareDiff(DIFF, { excludeGlobs: [], maxBytes: 100000 });
  const p = buildPrompt({ language: 'python', checks: { sast: { jobResult: 'failure', ...summarizeSast(SAST_FINDINGS) } }, diff, maxFindings: 5, nonce: 'n' });
  assert.match(p.system, /one item per\s+SAST finding/);
  assert.match(p.system, /ERROR -> high, WARNING -> medium, INFO -> low/);
  // Only rule, severity, file and line go to the model: no Semgrep message.
  assert.match(p.user, /subprocess-shell-true/);
  assert.doesNotMatch(p.user, /"message"/);
});

test('buildPrompt: rules for concerns-as-items, credentials labelled fake, scanner severities, no secret values', () => {
  const diff = prepareDiff(DIFF, { excludeGlobs: [], maxBytes: 100000 });
  const p = buildPrompt({ language: 'python', checks: {}, diff, maxFindings: 5, nonce: 'n' });
  assert.match(p.system, /Never describe a concern\s+in the assessment while leaving "items" empty/);
  assert.match(p.system, /even if a comment, name or file says it is fake/);
  assert.match(p.system, /CRITICAL or HIGH -> high/);
  assert.match(p.system, /Never repeat any part of a secret/);
  assert.match(p.system, /4\. security:/);
  assert.match(p.system, /"security"/);
});

// --- posting ---

// --- nothing to review (only excluded files changed) ---

const lockOnlyDiff = [
  'diff --git a/package-lock.json b/package-lock.json',
  '--- a/package-lock.json', '+++ b/package-lock.json', '@@ -1 +1 @@', '-a', '+b',
  'diff --git a/lib/gen/api.g.dart b/lib/gen/api.g.dart',
  '--- a/lib/gen/api.g.dart', '+++ b/lib/gen/api.g.dart', '@@ -1 +1 @@', '-a', '+b',
].join('\n');
const defaultExcludes = ['package-lock.json', '*.g.dart', '**/__generated__/**', '*_pb2.py'];

test('onlyExcludedFiles: true only when every changed file is excluded', () => {
  assert.equal(onlyExcludedFiles(prepareDiff(lockOnlyDiff, { excludeGlobs: defaultExcludes, maxBytes: 100000 })), true);
  // One real source file among the lockfiles -> the model still reviews it.
  assert.equal(onlyExcludedFiles(prepareDiff(`${lockOnlyDiff}\n${DIFF}`, { excludeGlobs: defaultExcludes, maxBytes: 100000 })), false);
  // An empty diff is not "only excluded": the review covers check results.
  assert.equal(onlyExcludedFiles(prepareDiff('', { excludeGlobs: defaultExcludes, maxBytes: 100000 })), false);
});

test('generated-file globs match at any depth', () => {
  assert.ok(globToRegExp('*.g.dart').test('lib/src/models/user.g.dart'));
  assert.ok(globToRegExp('*_pb2.py').test('proto/out/api_pb2.py'));
  assert.ok(globToRegExp('**/__generated__/**').test('src/__generated__/graphql.ts'));
  assert.ok(!globToRegExp('*.g.dart').test('lib/src/models/user.dart'));
});

test('renderNothingToReview: says why, lists the files, verdict from checks only', () => {
  const diff = prepareDiff(lockOnlyDiff, { excludeGlobs: defaultExcludes, maxBytes: 100000 });
  const md = renderNothingToReview({ checks: checksFixture(), diff, meta });
  assert.ok(md.startsWith(MARKER));
  assert.match(md, /Nothing for the AI to review/);
  assert.match(md, /AI model:\*\* not called/);
  // Said once, at the top only.
  assert.equal(md.match(/model/gi).length, 2); // the AI model line + the quote
  assert.match(md, /`package-lock\.json`/);
  assert.match(md, /`lib\/gen\/api\.g\.dart`/);
  // checksFixture has a failing lint job, so the verdict must not say "good".
  assert.match(md, /Needs changes/);
  assert.match(md, /\| Lint \| ❌ \|/);
});

test('renderNothingToReview: caps the file list', () => {
  const many = Array.from({ length: 30 }, (_, i) => `diff --git a/gen/f${i}.g.dart b/gen/f${i}.g.dart\n+x`).join('\n');
  const diff = prepareDiff(many, { excludeGlobs: defaultExcludes, maxBytes: 100000 });
  const md = renderNothingToReview({ checks: checksFixture(), diff, meta });
  assert.match(md, /…and 10 more/);
});

// --- table wording matches CI Result when the on/off flags are known ---

const emptyReview = () => validateReview(good({}), { maxFindings: 10 });
const ON = { lint: true, tests: true, coverage: true, dependencies: false, secrets: false };
const testsFailed = () => checksFixture({
  lint: { jobResult: 'success', data: { total: 0, errors: 0, warnings: 0, findings: [] } },
  tests: { jobResult: 'failure', data: summarizeTests(JEST, 'jest-results.json') },
  coverage: { jobResult: 'skipped', data: null },
});

test('renderMarkdown: with flags, coverage skipped after failing tests is ❌ with the reason', () => {
  const md = renderMarkdown({ review: emptyReview(), checks: testsFailed(), diff: diffFixture(), meta, enabled: ON });
  assert.match(md, /\| Coverage \| ❌ \| did not run because Unit tests did not pass \|/);
  assert.match(md, /\| Dependency scan \| ➖ \| turned off \|/);
});

test('renderMarkdown: without flags, keeps the plain wording (older callers)', () => {
  const md = renderMarkdown({ review: emptyReview(), checks: testsFailed(), diff: diffFixture(), meta });
  assert.match(md, /\| Coverage \| ➖ \| not run/);
});

test('renderNothingToReview: uses the CI Result wording when flags are given', () => {
  const diff = prepareDiff(lockOnlyDiff, { excludeGlobs: defaultExcludes, maxBytes: 100000 });
  const md = renderNothingToReview({ checks: testsFailed(), diff, meta, enabled: ON });
  assert.match(md, /\| Coverage \| ❌ \| did not run because Unit tests did not pass \|/);
  assert.match(md, /Needs changes/);
});

test('renderMarkdown: a turned-off check never counts as failing in the verdict', () => {
  const clean = checksFixture({ lint: { jobResult: 'success', data: { total: 0, errors: 0, warnings: 0, findings: [] } } });
  const md = renderMarkdown({ review: emptyReview(), checks: clean, diff: diffFixture(), meta, enabled: ON });
  // good() carries one medium AI point, so "Review suggested"; what matters
  // is that the two turned-off scans do not push it to "Needs changes".
  assert.doesNotMatch(md, /Needs changes/);
});

test('renderMarkdown: docs-only PR shows not-needed rows, not ❌', () => {
  const checks = checksFixture({
    lint: { jobResult: 'skipped', data: null },
    tests: { jobResult: 'skipped', data: null },
    coverage: { jobResult: 'skipped', data: null },
  });
  const md = renderMarkdown({ review: emptyReview(), checks, diff: diffFixture(), meta, enabled: ON, unneeded: true });
  assert.match(md, /\| Lint \| ⏭️ \| not needed/);
  assert.match(md, /\| Coverage \| ⏭️ \| not needed/);
  assert.doesNotMatch(md, /Needs changes/);
});

test('renderNothingToReview: docs-only reason says the AI did not run and lists the changed files', () => {
  const docsDiff = prepareDiff('diff --git a/README.md b/README.md\n+x\ndiff --git a/docs/setup.md b/docs/setup.md\n+y', { excludeGlobs: defaultExcludes, maxBytes: 100000 });
  const checks = checksFixture({
    lint: { jobResult: 'skipped', data: null },
    tests: { jobResult: 'skipped', data: null },
    coverage: { jobResult: 'skipped', data: null },
  });
  const md = renderNothingToReview({ checks, diff: docsDiff, meta, enabled: ON, unneeded: true, reason: 'docs-only' });
  assert.match(md, /\*\*AI model:\*\* not called: only docs or other skip-listed files changed/);
  assert.match(md, /No AI review: this PR changes only skip-listed files/);
  assert.match(md, /Changed file\(s\) \(2\)/);
  assert.match(md, /`docs\/setup\.md`/);
  assert.match(md, /Looks good/);
});

test('renderNothingToReview: lockfile reason also says the AI was not called', () => {
  const diff = prepareDiff(lockOnlyDiff, { excludeGlobs: defaultExcludes, maxBytes: 100000 });
  assert.match(renderNothingToReview({ checks: checksFixture(), diff, meta }), /\*\*AI model:\*\* not called: every changed file is a lockfile/);
  assert.throws(() => renderNothingToReview({ checks: checksFixture(), diff, meta, reason: 'nope' }), /unknown no-call reason/);
});

test('renderMarkdown: says which model ran and how many files it read', () => {
  const md = renderMarkdown({ review: emptyReview(), checks: checksFixture(), diff: diffFixture(), meta });
  assert.match(md, /\*\*AI model:\*\* `gpt-x` via `openai-compatible` reviewed \d+ of \d+ changed file\(s\)/);
  // Said once: the footer no longer repeats the model.
  assert.equal(md.match(/`gpt-x`/g).length, 1);
});

function fakeGithub(existing = []) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    const reply = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
    if (init.method === 'GET') return reply(200, existing);
    if (init.method === 'PATCH') return reply(200, { id: 99 });
    return reply(201, { id: 555 });
  };
  return { fetchImpl, calls };
}

test('postComment: creates a comment when none carries the marker', async () => {
  const { fetchImpl, calls } = fakeGithub([{ id: 1, body: 'hello', user: { login: 'someone' } }]);
  const r = await postComment(`${MARKER}\nbody`, { repo: 'o/r', prNumber: '5', token: 't', fetchImpl });
  assert.deepEqual(r, { action: 'created', id: 555 });
  assert.equal(calls.at(-1).method, 'POST');
  assert.ok(calls.at(-1).url.endsWith('/repos/o/r/issues/5/comments'));
});

test('postComment: updates the bot\'s own marked comment in place', async () => {
  const { fetchImpl, calls } = fakeGithub([{ id: 99, body: `${MARKER} old`, user: { login: 'github-actions[bot]' } }]);
  const r = await postComment(`${MARKER}\nnew`, { repo: 'o/r', prNumber: '5', token: 't', fetchImpl });
  assert.deepEqual(r, { action: 'updated', id: 99 });
  assert.equal(calls.at(-1).method, 'PATCH');
  assert.ok(calls.at(-1).url.endsWith('/issues/comments/99'));
});

test('postComment: never edits a human\'s comment that merely quotes the marker', async () => {
  const { fetchImpl, calls } = fakeGithub([{ id: 7, body: `${MARKER} quoted`, user: { login: 'human' } }]);
  const r = await postComment(`${MARKER}\nnew`, { repo: 'o/r', prNumber: '5', token: 't', fetchImpl });
  assert.equal(r.action, 'created');
  assert.equal(calls.at(-1).method, 'POST');
});

test('postComment: an API failure throws a message without the token', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, text: async () => 'Resource not accessible by integration t0ken' });
  await assert.rejects(postComment('x', { repo: 'o/r', prNumber: '5', token: 't0ken', fetchImpl }), (e) => /HTTP 403/.test(e.message) && !e.message.includes('t0ken'));
});

// ---------------------------------------------------------------------------
// Committed secrets never reach the provider (v1.4.1)
// ---------------------------------------------------------------------------

// Fake credentials, built from pieces so this file is not itself a finding.
const FAKE = {
  aws: `AKIA${'ZXCVBNMASDFGHJKL'}`,
  ghp: `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`,
  pat: `github_pat_${'11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz'}`,
  slack: `xoxb-${'123456789012-abcdefghijkl'}`,
  openai: `sk-proj-${'abcdefghijklmnopqrstuvwxyz012345'}`,
  anthropic: `sk-ant-${'api03-abcdefghijklmnopqrstuvwxyz'}`,
  google: `AIza${'SyA1234567890abcdefghijklmnopqrstuv'}`,
  stripe: `sk_live_${'abcdefghijklmnop1234'}`,
  jwt: `eyJ${'hbGciOiJIUzI1NiJ9'}.eyJ${'zdWIiOiIxMjM0NTY3ODkwIn0'}.${'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'}`,
  pw: `hunter2${'hunter2'}`,
  pemBody: `MIIEow${'IBAAKCAQEA7fakefakefakefakefake'}`,
};
const PEM = [`-----BEGIN RSA ${'PRIVATE KEY'}-----`, FAKE.pemBody, 'AAAAB3NzaC1yc2EAAAADAQABAAABAQ', `-----END RSA ${'PRIVATE KEY'}-----`];

test('redactSecrets: masks each well-known credential format', () => {
  const text = [
    `+aws_key = ${FAKE.aws}`,
    `+gh = ${FAKE.ghp} and ${FAKE.pat}`,
    `+slack ${FAKE.slack}`,
    `+openai ${FAKE.openai} anthropic ${FAKE.anthropic}`,
    `+google ${FAKE.google} stripe ${FAKE.stripe}`,
    `+jwt ${FAKE.jwt}`,
    `+DB_PASSWORD = "${FAKE.pw}"`,
    `+url = "postgres://admin:${FAKE.pw}@db:5432/x"`,
  ].join('\n');
  const r = redactSecrets(text);
  for (const [k, v] of Object.entries(FAKE)) if (k !== 'pemBody') assert.ok(!r.text.includes(v), `${k} still present`);
  assert.match(r.text, /\[REDACTED:aws-access-key\]/);
  assert.match(r.text, /DB_PASSWORD = "\[REDACTED:credential\]"/);
  assert.match(r.text, /postgres:\/\/admin:\[REDACTED:url-password\]@db/);
  assert.ok(r.count >= 11, `count ${r.count}`);
});

test('redactSecrets: a private key block is masked line by line, keeping diff markers and line count', () => {
  const diffLines = ['@@ -0,0 +1,6 @@', '+key = """', ...PEM.map((l) => `+${l}`), '+"""'];
  const r = redactSecrets(diffLines.join('\n'));
  assert.ok(!r.text.includes(FAKE.pemBody));
  assert.ok(!r.text.includes('AAAAB3Nza'));
  const out = r.text.split('\n');
  assert.equal(out.length, diffLines.length);
  assert.ok(out.slice(3, 6).every((l) => l === '+[REDACTED:private-key]'), out.join('|'));
  // A block whose END line was cut off is masked to the end of the text.
  const cut = redactSecrets(`+${PEM[0]}\n+${PEM[1]}`);
  assert.ok(!cut.text.includes(FAKE.pemBody));
});

test('redactSecrets: ordinary code is left alone', () => {
  const code = [
    'tokenizer = "bert-base-uncased"',
    'password_hint = "your pet name"',
    'if password == "": return None',
    'const token = req.headers["authorization"];',
    'skip = "sk-1"',
    'ASK_AKIA = 3',
    'git@github.com:org/repo.git',
    'https://example.com/path@v1',
  ].join('\n');
  const r = redactSecrets(code);
  assert.equal(r.text, code);
  assert.equal(r.count, 0);
});

test('sameFile: exact, or one path ends with the other', () => {
  assert.equal(sameFile('src/a.py', 'src/a.py'), true);
  assert.equal(sameFile('app/src/a.py', 'src/a.py'), true);
  assert.equal(sameFile('src/a.py', 'app/src/a.py'), true);
  assert.equal(sameFile('src/a.py', 'src/aa.py'), false);
  assert.equal(sameFile('xsrc/a.py', 'src/a.py'), false);
});

const SECRET_DIFF = [
  'diff --git a/src/app.py b/src/app.py',
  '+++ b/src/app.py',
  '+def add(a, b):',
  '+    return a + b',
  'diff --git a/src/ci_fixture/settings.py b/src/ci_fixture/settings.py',
  '+++ b/src/ci_fixture/settings.py',
  `+AWS_ACCESS_KEY_ID = "${FAKE.aws}"`,
  'diff --git a/package-lock.json b/package-lock.json',
  '+lock',
].join('\n');

test('prepareDiff: a file the secret scan flagged is withheld whole, before the size budget', () => {
  const d = prepareDiff(SECRET_DIFF, { excludeGlobs: ['package-lock.json'], maxBytes: 100000, withholdFiles: ['src/ci_fixture/settings.py'] });
  assert.deepEqual(d.withheldFiles, ['src/ci_fixture/settings.py']);
  assert.deepEqual(d.includedFiles, ['src/app.py']);
  assert.deepEqual(d.excludedFiles, ['package-lock.json']);
  assert.ok(!d.text.includes(FAKE.aws));
  assert.ok(!d.text.includes('settings.py'));
  assert.equal(d.files.length, 3);
});

test('summarizeSecrets: lists every flagged file, beyond the findings cap', () => {
  const many = JSON.stringify({ version: '2.1.0', runs: [{ results: Array.from({ length: 30 }, (_, i) => ({
    ruleId: 'generic-api-key', message: { text: 'x' },
    locations: [{ physicalLocation: { artifactLocation: { uri: `src/f${i}.py` }, region: { startLine: 1 } } }],
  })) }] });
  const s = summarizeSecrets(many, { workspace: '/w' });
  assert.equal(s.findings.length, 25);
  assert.equal(s.files.length, 30);
});

test('buildPrompt: names withheld files and explains [REDACTED] markers', () => {
  const d = prepareDiff(SECRET_DIFF, { maxBytes: 100000, withholdFiles: ['src/ci_fixture/settings.py'] });
  const p = buildPrompt({ language: 'python', checks: {}, diff: d, maxFindings: 5, nonce: 'n' });
  assert.match(p.user, /Files withheld \(secret-scan finding\): src\/ci_fixture\/settings\.py/);
  assert.match(p.system, /\[REDACTED:<kind>\]/);
  assert.match(p.system, /withheld/);
});

test('secretScanUnavailable: on without a report fails closed; off or with a report does not', () => {
  const on = { lint: true, tests: true, coverage: true, dependencies: true, secrets: true };
  const off = { ...on, secrets: false };
  const report = { total: 0, files: [], findings: [] };
  assert.equal(secretScanUnavailable({ jobResult: 'failure', data: null }, on), true);
  assert.equal(secretScanUnavailable({ jobResult: 'cancelled', data: null }, on), true);
  assert.equal(secretScanUnavailable({ jobResult: 'skipped', data: null }, on), true);
  assert.equal(secretScanUnavailable({ jobResult: 'failure', data: report }, on), false);
  assert.equal(secretScanUnavailable({ jobResult: 'skipped', data: null }, off), false);
  // Older caller without the flags: a scan that was not skipped counts as on.
  assert.equal(secretScanUnavailable({ jobResult: 'failure', data: null }, undefined), true);
  assert.equal(secretScanUnavailable({ jobResult: 'skipped', data: null }, undefined), false);
});

test('renderNothingToReview: secrets-unavailable says the diff was not sent', () => {
  const md = renderNothingToReview({ checks: cleanChecks(), diff: diffFixture(), meta, reason: 'secrets-unavailable' });
  assert.match(md, /\*\*AI model:\*\* not called: the secret scan results are unavailable/);
  assert.match(md, /diff was not sent to the model/);
});

test('renderMarkdown: the AI model line counts withheld files and masked values', () => {
  const d = prepareDiff(SECRET_DIFF, { maxBytes: 100000, withholdFiles: ['src/ci_fixture/settings.py'] });
  d.redacted = 2;
  const md = renderMarkdown({ review: emptyReview(), checks: cleanChecks(), diff: d, meta });
  assert.match(md, /1 withheld because the secret scan flagged them/);
  assert.match(md, /2 value\(s\) that look like credentials masked/);
});

// End to end: run the real `review` command against a local fake provider
// and check what it was sent.
const SCRIPT = fileURLToPath(new URL('../scripts/llm-review.mjs', import.meta.url));
const REPLY = JSON.stringify({ choices: [{ message: { content: JSON.stringify(good({})) } }] });

async function runReviewCli({ diff, sarif, secretResult = 'failure', secretsEnabled = 'true', ticket = null, reply = REPLY, event = null }) {
  const bodies = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(reply);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'llmr-'));
  writeFileSync(join(dir, 'pr.diff'), diff);
  mkdirSync(join(dir, 'secrets'));
  if (sarif) writeFileSync(join(dir, 'secrets', 'secret-scan.sarif'), sarif);
  const env = {
    PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
    LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: `http://127.0.0.1:${server.address().port}`, LLM_MODEL: 'fake', AI_TOKEN: 'tok',
    LLM_MAX_FINDINGS: '5', LLM_MAX_DIFF_KB: '100', LLM_TIMEOUT_SECONDS: '10', LLM_MAX_OUTPUT_TOKENS: '1000', COVERAGE_THRESHOLD: '80',
    LLM_OUTPUT_DIR: join(dir, 'out'), LLM_DIFF_FILE: join(dir, 'pr.diff'), LLM_EXCLUDE_PATHS: 'package-lock.json',
    LINT_ENABLED: 'false', UNIT_TEST_ENABLED: 'false', COVERAGE_ENABLED: 'false', DEPENDENCY_SCAN_ENABLED: 'false', SECRET_SCAN_ENABLED: secretsEnabled,
    LINT_RESULT: 'skipped', UNIT_TEST_RESULT: 'skipped', COVERAGE_RESULT: 'skipped', DEPENDENCY_SCAN_RESULT: 'skipped', SECRET_SCAN_RESULT: secretResult,
    SECRETS_DIR: join(dir, 'secrets'), GITHUB_WORKSPACE: '/w', LANGUAGE: 'python',
  };
  if (ticket) {
    writeFileSync(join(dir, 'ticket.json'), JSON.stringify(ticket));
    Object.assign(env, { TICKET_FILE: join(dir, 'ticket.json'), NOTION_TICKET_ENABLED: 'true', NOTION_TICKET_RESULT: 'success' });
  }
  if (event) {
    writeFileSync(join(dir, 'event.json'), JSON.stringify(event));
    env.GITHUB_EVENT_PATH = join(dir, 'event.json');
  }
  const child = spawn(process.execPath, [SCRIPT, 'review'], { env });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const code = await new Promise((r) => child.on('close', r));
  server.close();
  const md = readFileSync(join(dir, 'out', 'llm-review.md'), 'utf8');
  const commentFile = join(dir, 'out', 'ticket-comment.md');
  const ticketComment = existsSync(commentFile) ? readFileSync(commentFile, 'utf8') : null;
  return { code, out, bodies, md, ticketComment };
}

const SCAN_FINDS_SETTINGS = JSON.stringify({ version: '2.1.0', runs: [{ results: [{
  ruleId: 'aws-access-token', message: { text: 'redacted' },
  locations: [{ physicalLocation: { artifactLocation: { uri: 'src/ci_fixture/settings.py' }, region: { startLine: 1 } } }],
}] }] });
const SCAN_CLEAN = JSON.stringify({ version: '2.1.0', runs: [{ results: [] }] });

test('review CLI: a flagged file never reaches the provider, and the comment says it was withheld', async () => {
  const r = await runReviewCli({ diff: SECRET_DIFF, sarif: SCAN_FINDS_SETTINGS });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.bodies.length, 1);
  assert.ok(!r.bodies[0].includes(FAKE.aws), 'the AWS key was sent');
  assert.ok(r.bodies[0].includes('def add'), 'the clean file should still be reviewed');
  assert.match(r.md, /1 withheld because the secret scan flagged them/);
});

test('review CLI: a key the scan missed is masked before it is sent', async () => {
  const diff = ['diff --git a/src/app.py b/src/app.py', '+++ b/src/app.py', `+client = make(key="${FAKE.openai}", gh="${FAKE.ghp}")`].join('\n');
  const r = await runReviewCli({ diff, sarif: SCAN_CLEAN, secretResult: 'success' });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.bodies.length, 1);
  assert.ok(!r.bodies[0].includes(FAKE.openai) && !r.bodies[0].includes(FAKE.ghp), 'a key was sent');
  assert.match(r.bodies[0], /REDACTED:api-key/);
  assert.match(r.md, /2 value\(s\) that look like credentials masked/);
});

test('review CLI: with the secret scan off, known formats are still masked', async () => {
  const r = await runReviewCli({ diff: SECRET_DIFF, sarif: null, secretResult: 'skipped', secretsEnabled: 'false' });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.bodies.length, 1);
  assert.ok(!r.bodies[0].includes(FAKE.aws), 'the AWS key was sent');
});

test('review CLI: secret scan on but no report means no model call (fail closed)', async () => {
  const r = await runReviewCli({ diff: SECRET_DIFF, sarif: null, secretResult: 'failure' });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.bodies.length, 0, 'the model was called');
  assert.match(r.md, /not called: the secret scan results are unavailable/);
});

// --- Notion ticket ---

const TICKET = {
  status: 'found', details: 'full', id: 'TASK-142', url: 'https://www.notion.so/Fix-login-fedcba9876543210fedcba9876543210',
  title: 'Fix login on Safari', ticketStatus: 'In progress', criteriaTotal: 3, textTruncated: false,
  criteria: [{ text: 'Login works on Safari', checked: true }, { text: 'Error shown on bad password', checked: null }, { text: 'Design signs off', checked: null }],
  text: '## Acceptance criteria\n- [x] Login works on Safari',
};
const ticketReview = (over = {}) => good({
  ticket: {
    assessment: 'Mostly done.',
    criteria: [{ n: 1, status: 'met', note: 'src/b.ts handles Safari.' }, { n: 2, status: 'missing', note: 'No error message.' }],
    items: [{ severity: 'medium', title: 'Show an error on a bad password', detail: 'Criterion 2 is not done.' }],
    ...over,
  },
});

test('buildPrompt: without a ticket the prompt has no ticket section; with one it asks for one verdict per criterion', () => {
  const plain = buildPrompt({ language: 'ts', checks: {}, diff: diffFixture(), maxFindings: 5, nonce: 'n' });
  assert.match(plain.system, /Review all five areas/);
  assert.doesNotMatch(plain.system + plain.user, /ticket/i);
  const p = buildPrompt({ language: 'ts', checks: {}, diff: diffFixture(), maxFindings: 5, ticket: TICKET, nonce: 'n' });
  assert.match(p.system, /Review all six areas/);
  assert.match(p.system, /n = 1 to 3/);
  assert.match(p.system, /"criteria"/);
  // The ticket is inside the untrusted block, after the diff.
  const block = p.user.slice(p.user.indexOf('<<<BEGIN UNTRUSTED-n'), p.user.indexOf('<<<END UNTRUSTED-n'));
  assert.match(block, /## Linked ticket from Notion[\s\S]*"n": 2,\s*"text": "Error shown on bad password"/);
  assert.match(block, /"tickedInNotion": true/);
});

test('ticketForModel: numbered criteria, status and description', () => {
  const t = ticketForModel({ ...TICKET, ticketStatus: '', text: '', textTruncated: true });
  assert.equal(t.status, 'unknown');
  assert.equal(t.description, '(empty)');
  assert.equal(t.descriptionTruncated, true);
  assert.deepEqual(t.acceptanceCriteria[2], { n: 3, text: 'Design signs off' });
});

test('validateCriteria: keeps one valid entry per criterion in range, sorted', () => {
  const v = validateCriteria([
    { n: 2, status: 'MET', note: 'x' }, { n: 2, status: 'missing' }, { n: 0, status: 'met' }, { n: 4, status: 'met' },
    { n: 1, status: 'done' }, { n: '3', status: 'partial', note: 'y'.repeat(400) },
  ], 3);
  assert.deepEqual(v.map((c) => [c.n, c.status]), [[2, 'met'], [3, 'partial']]);
  assert.equal(v[1].note.length, 300);
  assert.deepEqual(validateCriteria('nope', 3), []);
});

test('validateReview: ticket output is used only when a ticket was given', () => {
  const without = validateReview(ticketReview(), { maxFindings: 10 });
  assert.equal(without.sections.ticket.items.length, 0);
  assert.deepEqual(without.sections.ticket.criteria, []);
  const withT = validateReview(ticketReview(), { maxFindings: 10, ticketCriteria: 3 });
  assert.equal(withT.sections.ticket.items.length, 1);
  assert.equal(withT.sections.ticket.criteria.length, 2);
  assert.equal(withT.sections.ticket.assessment, 'Mostly done.');
});

test('renderMarkdown: full mode shows the ticket line, every criterion with its verdict, and the points', () => {
  const review = validateReview(ticketReview(), { maxFindings: 10, ticketCriteria: 3 });
  const md = renderMarkdown({ review, checks: cleanChecks(), diff: diffFixture(), meta, ticket: TICKET, enabled: { ...ON, ticket: true } });
  assert.match(md, /\*\*Ticket:\*\* \[TASK-142 — Fix login on Safari\]\(https:\/\/www\.notion\.so\/[^)]+\) · Notion status: In progress · 1 of 3 acceptance criteria met \(AI\)/);
  assert.match(md, /### 6\. Ticket requirements\nMostly done\.\n\n- ✅ \*\*Met\*\* — Login works on Safari\n  src\/b\.ts handles Safari\./);
  assert.match(md, /- ❌ \*\*Missing\*\* — Error shown on bad password/);
  assert.match(md, /- ➖ \*\*Not assessed\*\* — Design signs off/);
  assert.match(md, /- \[ \] 🟠 \*\*Medium\*\* — Show an error on a bad password/);
  assert.match(md, /\| Notion ticket \|/);
});

test('renderMarkdown: link mode (public repo) shows no title, criteria text, notes or points from the ticket', () => {
  const review = validateReview(ticketReview(), { maxFindings: 10, ticketCriteria: 3 });
  const md = renderMarkdown({ review, checks: cleanChecks(), diff: diffFixture(), meta, ticket: { ...TICKET, details: 'link' } });
  assert.match(md, /\*\*Ticket:\*\* \[TASK-142\]\(/);
  assert.match(md, /- ✅ \*\*Met\*\* — criterion 1/);
  assert.doesNotMatch(md, /Safari|password|Mostly done|In progress/);
  assert.match(md, /1 AI point\(s\) about the ticket are not shown/);
  const stored = publicReview(review, { ...TICKET, details: 'link' });
  assert.deepEqual(stored.sections.ticket, { assessment: '', items: [], criteria: [{ n: 1, status: 'met' }, { n: 2, status: 'missing' }] });
  assert.equal(publicReview(review, TICKET), review);
});

test('renderMarkdown: no ticket file means no ticket line, section or row; a missing ticket is one line', () => {
  const md = renderMarkdown({ review: emptyReview(), checks: cleanChecks(), diff: diffFixture(), meta, enabled: ON });
  assert.doesNotMatch(md, /Ticket|Notion/);
  const none = renderMarkdown({ review: emptyReview(), checks: cleanChecks(), diff: diffFixture(), meta, ticket: { status: 'no-ref', reason: 'no ticket found in the PR' } });
  assert.match(none, /\*\*Ticket:\*\* none linked — no ticket found in the PR/);
  assert.doesNotMatch(none, /### 6\./);
});

test('ticketLine: no criteria count before the model ran', () => {
  assert.doesNotMatch(ticketLine(TICKET), /criteria met/);
  assert.equal(ticketLine(null), null);
});

test('renderNothingToReview: still shows the ticket line', () => {
  const md = renderNothingToReview({ checks: cleanChecks(), diff: diffFixture(), meta, reason: 'docs-only', ticket: TICKET });
  assert.match(md, /\*\*Ticket:\*\* \[TASK-142/);
});

test('checkStatuses: the ticket row from the check\'s result file', () => {
  const s = (data, jobResult = 'success') => checkStatuses(checksFixture({ ticket: { jobResult, data } })).ticket;
  assert.deepEqual(s({ status: 'found', id: 'TASK-1', criteriaTotal: 2, reason: '' }), { state: 'pass', text: 'TASK-1 found, 2 acceptance criteria' });
  assert.equal(s({ status: 'no-ref', reason: 'no ticket', criteriaTotal: 0 }).state, 'warn');
  assert.equal(s({ status: 'no-ref', reason: 'no ticket', criteriaTotal: 0 }, 'failure').state, 'fail');
  assert.equal(s({ status: 'skipped', reason: 'fork', criteriaTotal: 0 }).state, 'skipped');
});

test('review CLI: the ticket reaches the model and its verdicts reach the comment', async () => {
  const reply = JSON.stringify({ choices: [{ message: { content: JSON.stringify(ticketReview()) } }] });
  const r = await runReviewCli({ diff: DIFF, sarif: SCAN_CLEAN, secretResult: 'success', ticket: TICKET, reply });
  assert.equal(r.code, 0, r.out);
  assert.match(r.bodies[0], /Linked ticket from Notion/);
  assert.match(r.bodies[0], /Error shown on bad password/);
  assert.match(r.md, /- ❌ \*\*Missing\*\* — Error shown on bad password/);
});

test('buildPrompt: "pr" notes only when asked; a public ticket must stay out of them', () => {
  const plain = buildPrompt({ language: 'ts', checks: {}, diff: diffFixture(), maxFindings: 5, ticket: TICKET, nonce: 'n' });
  assert.doesNotMatch(plain.system, /"pr"/);
  const p = buildPrompt({ language: 'ts', checks: {}, diff: diffFixture(), maxFindings: 5, ticket: TICKET, prNotes: true, nonce: 'n' });
  assert.match(p.system, /Also fill "pr"/);
  assert.match(p.system, /the linked ticket gives the why/);
  assert.doesNotMatch(p.system, /confidential/);
  const hidden = buildPrompt({ language: 'ts', checks: {}, diff: diffFixture(), maxFindings: 5, ticket: TICKET, prNotes: true, hideTicket: true, nonce: 'n' });
  assert.match(hidden.system, /ticket's text is confidential/);
  assert.doesNotMatch(hidden.system, /gives the why/);
  // No ticket found, but the template comment still wants a summary.
  const noTicket = buildPrompt({ language: 'ts', checks: {}, diff: diffFixture(), maxFindings: 5, prNotes: true, nonce: 'n' });
  assert.match(noTicket.system, /Review all five areas[\s\S]*Also fill "pr"/);
});

test('validatePrNotes / validateReview: pr is cleaned and only kept when asked', () => {
  const pr = validatePrNotes({ summary: ' Adds x. ', tests: [{ file: 'tests/a.py', name: 'checks a' }, { file: 'b' }, 'junk'], type: ['Feature', 'feature', 'chore', 'breaking'] });
  assert.deepEqual(pr, { summary: 'Adds x.', tests: [{ file: 'tests/a.py', name: 'checks a' }], types: ['feature', 'breaking'] });
  assert.deepEqual(validatePrNotes(undefined), { summary: '', tests: [], types: [] });
  const obj = { ...good(), pr: { summary: 's', tests: [], type: ['bug'] } };
  assert.equal(validateReview(obj, { maxFindings: 5 }).pr, undefined);
  assert.deepEqual(validateReview(obj, { maxFindings: 5, prNotes: true }).pr, { summary: 's', tests: [], types: ['bug'] });
});

test('review CLI: writes the PR-template comment with the AI summary, tests and type', async () => {
  const body = { ...ticketReview(), pr: { summary: 'Fixes the Safari login.', tests: [{ file: 'tests/b.test.ts', name: 'logs in on Safari' }], type: ['bug'] } };
  const reply = JSON.stringify({ choices: [{ message: { content: JSON.stringify(body) } }] });
  const event = { pull_request: { title: '[TASK-142] Safari login', body: '', number: 3, user: { login: 'dev' }, head: { ref: 'x', repo: { full_name: 'o/r' } }, base: { repo: { full_name: 'o/r' } } }, repository: { visibility: 'private' } };
  const r = await runReviewCli({ diff: DIFF, sarif: SCAN_CLEAN, secretResult: 'success', ticket: TICKET, reply, event });
  assert.equal(r.code, 0, r.out);
  assert.match(r.bodies[0], /Also fill \\"pr\\"/);
  assert.match(r.ticketComment, /## Description\n\nFixes the Safari login\./);
  assert.match(r.ticketComment, /Fixes \[TASK-142 — Fix login on Safari\]/);
  assert.match(r.ticketComment, /- \[x\] Bug fix[\s\S]*AI review \(a suggestion\)/);
  // Unit tests are off in this fixture, so the listed test is not ticked.
  assert.match(r.ticketComment, /- \[ \] `tests\/b\.test\.ts` — logs in on Safari/);
  assert.match(r.ticketComment, /## Acceptance criteria \(3\)/);
});

test('review CLI: no template comment when the ticket check is off or skipped the PR', async () => {
  const off = await runReviewCli({ diff: DIFF, sarif: SCAN_CLEAN, secretResult: 'success' });
  assert.equal(off.ticketComment, null);
  assert.doesNotMatch(off.bodies[0], /Also fill/);
  const skipped = await runReviewCli({ diff: DIFF, sarif: SCAN_CLEAN, secretResult: 'success', ticket: { status: 'skipped', reason: 'bot' } });
  assert.equal(skipped.ticketComment, null);
  const missing = await runReviewCli({ diff: DIFF, sarif: SCAN_CLEAN, secretResult: 'success', ticket: { status: 'no-ref', reason: 'no ticket found in the PR' } });
  assert.match(missing.ticketComment, /No linked ticket/);
});

test('review CLI: an unreadable ticket file is a warning and the review goes on', async () => {
  const r = await runReviewCli({ diff: DIFF, sarif: SCAN_CLEAN, secretResult: 'success', ticket: { status: 'found', details: 'full' } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /::warning::AI review: could not read the ticket file/);
  assert.doesNotMatch(r.bodies[0], /Linked ticket/);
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
