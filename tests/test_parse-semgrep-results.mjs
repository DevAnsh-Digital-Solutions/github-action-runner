#!/usr/bin/env node
// tests/test_parse-semgrep-results.mjs
//
// Unit tests for scripts/parse-semgrep-results.mjs (and summarizeSast in
// scripts/check-results.mjs, which reads what that script writes). The sample
// is trimmed from a real `semgrep scan --json-output` run (Semgrep 1.188.0).
// Run directly:
//   node tests/test_parse-semgrep-results.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  compactFindings, countBySeverity, extractFindings, formatAnnotations, formatFindingsMarkdown, formatFindingsText, formatSummaryMarkdown,
  normalizeFailOn, normalizeSeverity, scanErrors, stripSnippets, summarizeFindings,
} from '../scripts/parse-semgrep-results.mjs';
import { checkStatuses, summarizeSast } from '../scripts/check-results.mjs';

let failures = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });

const SCRIPT = fileURLToPath(new URL('../scripts/parse-semgrep-results.mjs', import.meta.url));

const result = (id, path, line, severity, extra = {}) => ({
  check_id: id,
  path,
  start: { line, col: 1 },
  end: { line, col: 20 },
  extra: { message: `message for ${id}`, severity, lines: 'requires login', metadata: {}, ...extra },
});

const SAMPLE = {
  version: '1.188.0',
  results: [
    result('python.lang.security.insecure-hash-algorithms-md5.insecure-hash-algorithm-md5', 'app.py', 8, 'WARNING', {
      metadata: { cwe: ['CWE-327: Use of a Broken or Risky Cryptographic Algorithm'], source: 'https://semgrep.dev/r/python.lang.security.insecure-hash-algorithms-md5.insecure-hash-algorithm-md5' },
    }),
    result('python.lang.security.audit.subprocess-shell-true.subprocess-shell-true', 'app.py', 5, 'ERROR', { metadata: { cwe: ['CWE-78: OS Command Injection'] } }),
    result('rules.local-info', 'b/util.py', 2, 'INFO'),
  ],
  errors: [],
  paths: { scanned: ['app.py', 'b/util.py'] },
};

const EMPTY = { version: '1.188.0', results: [], errors: [], paths: { scanned: ['a.py'] } };

// --- severity handling ---

test('normalizeSeverity: the three Semgrep levels, aliases, and an unknown level', () => {
  assert.equal(normalizeSeverity('ERROR'), 'ERROR');
  assert.equal(normalizeSeverity('warning'), 'WARNING');
  assert.equal(normalizeSeverity('INFO'), 'INFO');
  assert.equal(normalizeSeverity('CRITICAL'), 'ERROR');
  assert.equal(normalizeSeverity('HIGH'), 'ERROR');
  assert.equal(normalizeSeverity('MEDIUM'), 'WARNING');
  assert.equal(normalizeSeverity('LOW'), 'INFO');
  // Unknown: visible, advisory, never silently dropped or promoted to blocking.
  assert.equal(normalizeSeverity('SOMETHING_NEW'), 'WARNING');
  assert.equal(normalizeSeverity(undefined), 'WARNING');
});

test('normalizeFailOn: strict, so a typo cannot turn the gate off', () => {
  assert.equal(normalizeFailOn('error'), 'ERROR');
  assert.equal(normalizeFailOn(' Warning '), 'WARNING');
  assert.throws(() => normalizeFailOn('CRITICAL'), /invalid fail_on 'CRITICAL'/);
  assert.throws(() => normalizeFailOn(''), /invalid fail_on/);
  assert.throws(() => normalizeFailOn(undefined), /invalid fail_on/);
});

// --- extraction ---

test('extractFindings: most severe first, then file and line; CWE and rule page picked up', () => {
  const f = extractFindings(SAMPLE);
  assert.deepEqual(f.map((x) => [x.severity, x.file, x.line]), [['ERROR', 'app.py', 5], ['WARNING', 'app.py', 8], ['INFO', 'b/util.py', 2]]);
  assert.equal(f[0].cwe, 'CWE-78');
  assert.equal(f[0].url, null); // no registry page in its metadata
  assert.equal(f[1].url, 'https://semgrep.dev/r/python.lang.security.insecure-hash-algorithms-md5.insecure-hash-algorithm-md5');
  assert.equal(f[2].cwe, null);
});

test('extractFindings: only semgrep.dev links are kept, so a rule cannot plant another URL', () => {
  const f = extractFindings({ results: [result('r', 'a.py', 1, 'ERROR', { metadata: { source: 'https://evil.example/x' } })] });
  assert.equal(f[0].url, null);
});

test('extractFindings: tolerates missing optional fields', () => {
  const f = extractFindings({ results: [{ check_id: 'r', path: 'a.py', extra: {} }] });
  assert.equal(f[0].severity, 'WARNING');
  assert.equal(f[0].line, null);
  assert.equal(f[0].message, '');
});

test('extractFindings: rejects JSON that is not Semgrep output', () => {
  assert.throws(() => extractFindings(null), /does not look like semgrep/);
  assert.throws(() => extractFindings([]), /does not look like semgrep/);
  assert.throws(() => extractFindings({}), /does not look like semgrep/);
  assert.throws(() => extractFindings({ results: 'x' }), /does not look like semgrep/);
});

// --- counting and the gate ---

test('summarizeFindings: counts per level and the number at or above fail_on', () => {
  const f = extractFindings(SAMPLE);
  assert.deepEqual(countBySeverity(f), { ERROR: 1, WARNING: 1, INFO: 1 });
  assert.equal(summarizeFindings(f, 'ERROR', SAMPLE).atOrAbove, 1);
  assert.equal(summarizeFindings(f, 'WARNING', SAMPLE).atOrAbove, 2);
  assert.equal(summarizeFindings(f, 'INFO', SAMPLE).atOrAbove, 3);
  const s = summarizeFindings(f, 'error', SAMPLE);
  assert.equal(s.failOn, 'ERROR');
  assert.equal(s.total, 3);
  assert.equal(s.scannedFiles, 2);
});

test('summarizeFindings: a clean scan, and a missing paths field', () => {
  const s = summarizeFindings(extractFindings(EMPTY), 'ERROR', EMPTY);
  assert.equal(s.total, 0);
  assert.equal(s.atOrAbove, 0);
  // Not known is null, not 0: only a real zero fails the "scanned nothing" guard.
  assert.equal(summarizeFindings([], 'ERROR', { results: [] }).scannedFiles, null);
  assert.equal(summarizeFindings([], 'ERROR', { results: [], paths: { scanned: [] } }).scannedFiles, 0);
});

test('scanErrors: splits fatal errors from warnings', () => {
  assert.deepEqual(scanErrors({}), { total: 0, fatal: 0, warnings: 0 });
  assert.deepEqual(scanErrors({ errors: [{ level: 'warn' }, { level: 'error' }, { level: 'warn' }] }), { total: 3, fatal: 1, warnings: 2 });
});

// --- rendering ---

test('formatFindingsMarkdown: table with rule link, CWE and location; escapes pipes', () => {
  const md = formatFindingsMarkdown(extractFindings(SAMPLE));
  assert.match(md, /^\| Severity \| Rule \| Location \| Message \|/);
  assert.match(md, /\| ERROR \| `subprocess-shell-true` \(CWE-78\) \| `app\.py:5` \|/);
  assert.match(md, /\[insecure-hash-algorithm-md5\]\(https:\/\/semgrep\.dev\/r\//);
  const piped = formatFindingsMarkdown(extractFindings({ results: [result('r', 'a.py', 1, 'ERROR', { message: 'a | b' })] }));
  assert.match(piped, /a \\\| b/);
  assert.equal(formatFindingsMarkdown([]), 'No findings.');
});

test('formatFindingsMarkdown: caps the rows and says how many were left out', () => {
  const many = Array.from({ length: 5 }, (_, i) => result(`r${i}`, 'a.py', i + 1, 'WARNING'));
  const md = formatFindingsMarkdown(extractFindings({ results: many }), { maxRows: 2 });
  assert.match(md, /3 more finding\(s\) not shown/);
});

test('formatFindingsText: aligned columns, full rule id', () => {
  const text = formatFindingsText(extractFindings(SAMPLE));
  const lines = text.split('\n');
  assert.match(lines[0], /^Severity\s+Rule\s+Location\s+Message$/);
  assert.match(lines[2], /^ERROR\s+python\.lang\.security\.audit\.subprocess-shell-true\.subprocess-shell-true\s+app\.py:5/);
  assert.equal(formatFindingsText([]), 'No findings.');
});

test('formatAnnotations: one workflow command per finding, escaped, capped, with the right level', () => {
  const lines = formatAnnotations(extractFindings(SAMPLE));
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^::error file=app\.py,line=5,title=SAST ERROR%3A subprocess-shell-true::/);
  assert.match(lines[1], /^::warning /);
  assert.match(lines[2], /^::notice file=b\/util\.py,line=2,/);
  // A newline, a percent sign or a comma must not break out of the command.
  const [a] = formatAnnotations(extractFindings({ results: [result('r', 'a,b.py', 1, 'ERROR', { message: '50% done\nsecond line' })] }));
  assert.match(a, /file=a%2Cb\.py/);
  assert.match(a, /::50%25 done second line$/);
  assert.doesNotMatch(a, /\n/);
  const many = Array.from({ length: 30 }, (_, i) => result(`r${i}`, 'a.py', i + 1, 'WARNING'));
  assert.equal(formatAnnotations(extractFindings({ results: many })).length, 15);
  assert.equal(formatAnnotations(extractFindings({ results: many }), { max: 4 }).length, 4);
});

// --- compact file for CI Result / the AI review ---

test('compactFindings: no message, no code, capped', () => {
  const c = compactFindings(extractFindings(SAMPLE));
  assert.deepEqual(c.counts, { ERROR: 1, WARNING: 1, INFO: 1 });
  assert.deepEqual(Object.keys(c.findings[0]).sort(), ['file', 'line', 'rule', 'severity']);
  assert.doesNotMatch(JSON.stringify(c), /message for/);
  const many = Array.from({ length: 80 }, (_, i) => result(`r${i}`, 'a.py', i + 1, 'WARNING'));
  const capped = compactFindings(extractFindings({ results: many }), { maxItems: 10 });
  assert.equal(capped.total, 80);
  assert.equal(capped.findings.length, 10);
});

test('summarizeSast: reads the compact file, and refuses anything else', () => {
  const s = summarizeSast(JSON.stringify(compactFindings(extractFindings(SAMPLE))));
  assert.equal(s.total, 3);
  assert.deepEqual(s.counts, { ERROR: 1, WARNING: 1, INFO: 1 });
  assert.equal(s.findings[0].file, 'app.py');
  assert.throws(() => summarizeSast('{"results":[]}'), /does not look like a SAST findings summary/);
  assert.throws(() => summarizeSast('not json'));
});

test('checkStatuses: SAST row — clean passes, advisory findings warn, a failed job fails, no output is flagged', () => {
  const clean = { jobResult: 'success', data: { total: 0, counts: { ERROR: 0, WARNING: 0, INFO: 0 }, findings: [] } };
  const found = (jobResult) => ({ jobResult, data: { total: 2, counts: { ERROR: 1, WARNING: 1, INFO: 0 }, findings: [] } });
  const base = (sast) => {
    const none = { jobResult: 'skipped', data: null };
    return checkStatuses({ lint: none, tests: none, coverage: none, dependencies: none, secrets: none, sast });
  };
  assert.deepEqual(base(clean).sast, { state: 'pass', text: 'no findings' });
  assert.deepEqual(base(found('success')).sast, { state: 'warn', text: '2 finding(s): 1 error, 1 warning' });
  assert.equal(base(found('failure')).sast.state, 'fail');
  assert.equal(base({ jobResult: 'skipped', data: null }).sast.state, 'skipped');
  assert.equal(base({ jobResult: 'failure', data: null }).sast.state, 'fail');
  // An older caller that passes no SAST entry at all is treated as "not run".
  const none = { jobResult: 'skipped', data: null };
  assert.equal(checkStatuses({ lint: none, tests: none, coverage: none, dependencies: none, secrets: none }).sast.state, 'skipped');
});

// --- SARIF snippets ---

test('stripSnippets: removes embedded source lines and nothing else', () => {
  const sarif = {
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'Semgrep OSS', rules: [{ id: 'r', properties: { tags: ['security'] } }] } },
      results: [{
        ruleId: 'r',
        message: { text: 'a finding' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'app.py' }, region: { startLine: 3, endLine: 3, snippet: { text: 'key = "AKIA..."' } }, contextRegion: { startLine: 2, snippet: { text: 'more code' } } } }],
      }],
    }],
  };
  const original = JSON.stringify(sarif);
  const text = stripSnippets(sarif);
  assert.equal(JSON.stringify(sarif), original, 'the input is not modified');
  assert.doesNotMatch(text, /AKIA|more code|snippet|contextRegion/);
  const cleaned = JSON.parse(text);
  const loc = cleaned.runs[0].results[0].locations[0].physicalLocation;
  assert.deepEqual(loc.region, { startLine: 3, endLine: 3 });
  assert.equal(loc.artifactLocation.uri, 'app.py');
  assert.equal(cleaned.runs[0].results[0].message.text, 'a finding');
  assert.deepEqual(cleaned.runs[0].tool.driver.rules[0].properties.tags, ['security']);
});

// --- CLI ---

function runCli(args, fileContents) {
  const dir = mkdtempSync(join(tmpdir(), 'parse-semgrep-'));
  const file = join(dir, 'semgrep-results.json');
  if (fileContents !== undefined) writeFileSync(file, fileContents);
  const out = join(dir, 'out');
  const r = spawnSync(process.execPath, [SCRIPT, ...args.map((a) => (a === '<file>' ? file : a === '<out>' ? out : a))], { encoding: 'utf8' });
  return { ...r, dir, file, out };
}

test('CLI: report mode writes the summary, text table, compact file and env file, and prints annotations', () => {
  const r = runCli(['<file>', 'ERROR', '<out>'], JSON.stringify(SAMPLE));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split('\n').length, 3, 'one annotation per finding');
  const summary = readFileSync(join(r.out, 'summary.md'), 'utf8');
  assert.match(summary, /^### SAST \(Semgrep\)/);
  assert.match(summary, /Scanned 2 file\(s\)\. Fails on: ERROR and above — 1 finding\(s\) at\/above\./);
  assert.match(summary, /\| Severity \| Rule \|/);
  assert.match(readFileSync(join(r.out, 'findings.txt'), 'utf8'), /^Severity/);
  const compact = JSON.parse(readFileSync(join(r.out, 'sast-findings.json'), 'utf8'));
  assert.equal(compact.total, 3);
  assert.equal(readFileSync(join(r.out, 'report.env'), 'utf8'), 'scanned=2\ntotal=3\nat_or_above=1\n');
});

test('CLI: report mode on a clean scan prints no annotations and no findings table', () => {
  const r = runCli(['<file>', 'WARNING', '<out>'], JSON.stringify({ results: [], errors: [], paths: { scanned: ['a.py'] } }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  const summary = readFileSync(join(r.out, 'summary.md'), 'utf8');
  assert.doesNotMatch(summary, /#### Findings/);
  assert.equal(readFileSync(join(r.out, 'report.env'), 'utf8'), 'scanned=1\ntotal=0\nat_or_above=0\n');
});

test('formatSummaryMarkdown: scan problems are called out, and an unknown file count is not shown as 0', () => {
  const json = { results: [], errors: [{ level: 'warn' }, { level: 'error' }] };
  const summary = summarizeFindings([], 'ERROR', json);
  const md = formatSummaryMarkdown(summary, []);
  assert.match(md, /Scanned an unknown number of file\(s\)/);
  assert.match(md, /2 problem\(s\) while scanning \(1 warning, 1 error\)/);
});

test('CLI: an invalid fail_on exits 1 with the allowed values, before reading the file', () => {
  const r = runCli(['<file>', 'CRITICAL', '<out>']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /invalid fail_on 'CRITICAL'. Expected one of: ERROR, WARNING, INFO/);
});

test('CLI: an unreadable or non-Semgrep file exits 1 with a clear message', () => {
  const missing = runCli(['<file>', 'ERROR', '<out>']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /could not read semgrep results file/);
  const bad = runCli(['<file>', 'ERROR', '<out>'], '{"hello":1}');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /could not parse semgrep results file/);
  const notJson = runCli(['<file>', 'ERROR', '<out>'], 'oops');
  assert.equal(notJson.status, 1);
});

test('CLI: usage error without arguments', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage:/);
});

test('CLI: strip-snippets writes a copy without code and exits 1 on a bad input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parse-semgrep-'));
  const input = join(dir, 'in.sarif');
  const output = join(dir, 'out.sarif');
  writeFileSync(input, JSON.stringify({ runs: [{ results: [{ locations: [{ physicalLocation: { region: { startLine: 1, snippet: { text: 'secret = 1' } } } }] }] }] }));
  const ok = spawnSync(process.execPath, [SCRIPT, 'strip-snippets', input, output], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(readFileSync(output, 'utf8'), /secret = 1|snippet/);
  const bad = spawnSync(process.execPath, [SCRIPT, 'strip-snippets', join(dir, 'missing.sarif'), output], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /could not strip snippets/);
  // The action strips in place: input and output may be the same file.
  const inPlace = spawnSync(process.execPath, [SCRIPT, 'strip-snippets', input, input], { encoding: 'utf8' });
  assert.equal(inPlace.status, 0, inPlace.stderr);
  assert.doesNotMatch(readFileSync(input, 'utf8'), /secret = 1|snippet/);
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
