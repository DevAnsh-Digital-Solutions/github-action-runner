// scripts/check-results.mjs
//
// Shared by the AI review (scripts/llm-review.mjs) and the CI Result job
// (scripts/ci-result.mjs): turns each check's real output files (lint SARIF,
// test report, coverage report, osv-scanner JSON, secret-scan SARIF, SAST
// findings summary, and the check-summary.json of the format, type, build and
// PR title checks; osv-scanner JSON again for the image scan) into
// compact facts and one status per check, and posts/updates a marked PR
// comment. Nothing here talks to an LLM. Unit-tested in
// tests/test_llm-review.mjs and tests/test_ci-result.mjs.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { scrub } from './llm-client.mjs';
import { extractResults } from './summarize-sarif.mjs';
import { parseJunit } from './summarize-junit.mjs';
import { buildResult, parseCoverageText } from './parse-coverage.mjs';
import { extractFindings } from './parse-osv-results.mjs';
import { TIERS as SAST_TIERS } from './parse-semgrep-results.mjs';

// ---------------------------------------------------------------------------
// Check outputs -> compact facts
// ---------------------------------------------------------------------------

const stripAnsi = (s) => String(s ?? '').replace(/\u001b\[[0-9;]*m/g, '');

function shorten(text, max) {
  const t = stripAnsi(text).replace(/\r/g, '').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// summarizeLint(sarifText, {workspace, maxItems}) -> {total, errors, warnings, findings}
export function summarizeLint(sarifText, { workspace = process.env.GITHUB_WORKSPACE, maxItems = 40 } = {}) {
  const all = extractResults(JSON.parse(sarifText), { workspace });
  const rank = { error: 0, warning: 1 };
  const sorted = [...all].sort((a, b) => (rank[a.level] ?? 2) - (rank[b.level] ?? 2));
  return {
    total: all.length,
    errors: all.filter((r) => r.level === 'error').length,
    warnings: all.filter((r) => r.level === 'warning').length,
    findings: sorted.slice(0, maxItems).map((r) => ({
      rule: r.ruleId, level: r.level, file: r.file, line: r.line, message: shorten(r.message, 300),
    })),
  };
}

// parseTestJson(json) -> same shape as summarize-junit's parseJunit. Handles
// the Jest report format, which Vitest's `json` reporter also writes.
export function parseTestJson(json) {
  if (!json || typeof json !== 'object' || typeof json.numTotalTests !== 'number') {
    throw new Error('no numTotalTests key — this does not look like a Jest/Vitest JSON report');
  }
  const failures = [];
  for (const suite of json.testResults ?? []) {
    const cases = suite.assertionResults ?? [];
    for (const c of cases) {
      if (c.status === 'failed') {
        failures.push({ name: c.fullName ?? c.title ?? '(unnamed test)', message: shorten((c.failureMessages ?? [])[0] ?? '(no message)', 400) });
      }
    }
    // A suite that failed to run at all (syntax/import error) has no cases.
    if (suite.status === 'failed' && cases.length === 0) {
      failures.push({ name: suite.name ?? '(unnamed suite)', message: shorten(suite.message ?? 'test suite failed to run', 400) });
    }
  }
  return {
    total: json.numTotalTests,
    passed: json.numPassedTests ?? 0,
    failed: json.numFailedTests ?? 0,
    skipped: (json.numPendingTests ?? 0) + (json.numTodoTests ?? 0),
    failures,
  };
}

// summarizeTests(text, fileName, {maxItems}) -> {total, passed, failed, skipped, failures}
export function summarizeTests(text, fileName, { maxItems = 25 } = {}) {
  const r = fileName.endsWith('.xml') ? parseJunit(text) : parseTestJson(JSON.parse(text));
  return {
    total: r.total, passed: r.passed, failed: r.failed, skipped: r.skipped,
    failures: r.failures.slice(0, maxItems).map((f) => ({ name: shorten(f.name, 200), message: shorten(f.message, 400) })),
  };
}

// perFileCoverage(text) -> [{file, pct}] for lcov, Istanbul json-summary or
// Cobertura. Best effort: this only refines the review, so a parse problem
// yields [] rather than an error.
export function perFileCoverage(text) {
  try {
    const out = [];
    if (text.trimStart().startsWith('<')) {
      for (const m of text.matchAll(/<class\b[^>]*>/g)) {
        const file = m[0].match(/\sfilename="([^"]*)"/)?.[1];
        const rate = m[0].match(/\sline-rate="([^"]*)"/)?.[1];
        if (file && rate !== undefined && !Number.isNaN(Number(rate))) out.push({ file, pct: Math.round(Number(rate) * 10000) / 100 });
      }
      return out;
    }
    if (text.trimStart().startsWith('{')) {
      for (const [file, v] of Object.entries(JSON.parse(text))) {
        if (file !== 'total' && typeof v?.lines?.pct === 'number') out.push({ file, pct: v.lines.pct });
      }
      return out;
    }
    let file = null;
    let found = 0;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (line.startsWith('SF:')) { file = line.slice(3); found = 0; }
      else if (line.startsWith('LF:')) found = Number(line.slice(3));
      else if (line.startsWith('LH:') && file && found > 0) out.push({ file, pct: Math.round((Number(line.slice(3)) / found) * 10000) / 100 });
    }
    return out;
  } catch {
    return [];
  }
}

const normPath = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
const samePath = (a, b) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

// summarizeCoverage(text, threshold, {changedFiles, maxFiles}) ->
//   {lines, branches, functions, threshold, passed, lowFiles}
// lowFiles: the lowest-covered files, preferring ones this PR touched.
export function summarizeCoverage(text, threshold, { changedFiles = [], maxFiles = 10, workspace = process.env.GITHUB_WORKSPACE } = {}) {
  const result = buildResult(parseCoverageText(text), threshold);
  // lcov and Istanbul write absolute paths; make them repo-relative so they
  // match the diff and read cleanly in the comment.
  const root = workspace ? `${normPath(workspace).replace(/\/+$/, '')}/` : null;
  const rel = (p) => (root && normPath(p).startsWith(root) ? normPath(p).slice(root.length) : normPath(p));
  const files = perFileCoverage(text).map((f) => ({ file: rel(f.file), pct: f.pct }));
  const changed = changedFiles.map(normPath);
  const touched = files.filter((f) => changed.some((c) => samePath(f.file, c)));
  const pool = (touched.length > 0 ? touched : files).filter((f) => f.pct < 100);
  pool.sort((a, b) => a.pct - b.pct);
  return {
    lines: result.lines, branches: result.branches, functions: result.functions,
    threshold: result.threshold, passed: result.passed,
    lowFiles: pool.slice(0, maxFiles),
    lowFilesAreChangedOnly: touched.length > 0,
  };
}

const DEP_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];

// summarizeDependencies(osvJsonText, {maxItems}) -> {total, counts, findings}
// From osv-scanner's JSON (the same file the dependency-scan check gates on),
// merged per vulnerability, highest severity first.
export function summarizeDependencies(osvText, { maxItems = 25 } = {}) {
  const all = extractFindings(JSON.parse(osvText));
  const counts = Object.fromEntries(DEP_SEVERITIES.map((s) => [s, all.filter((f) => f.severity === s).length]));
  return {
    total: all.length,
    counts,
    findings: all.slice(0, maxItems).map((f) => ({
      severity: f.severity, package: f.package, installed: f.version, advisory: f.id, fixedIn: f.fixedIn ?? null,
    })),
  };
}

// summarizeSecrets(sarifText, {workspace, maxItems}) -> {total, findings}
// Rule, file and line only. The finding's message is dropped on purpose: even
// with gitleaks --redact it describes the match, and nothing about a secret's
// value may reach the model or the PR comment.
export function summarizeSecrets(sarifText, { workspace = process.env.GITHUB_WORKSPACE, maxItems = 25 } = {}) {
  const all = extractResults(JSON.parse(sarifText), { workspace });
  // files: every flagged file, not just the first maxItems findings, so the AI
  // review can hold all of them back from the model (llm-review.mjs).
  const files = [...new Set(all.map((r) => r.file).filter(Boolean))];
  return { total: all.length, files, findings: all.slice(0, maxItems).map((r) => ({ rule: r.ruleId, file: r.file, line: r.line })) };
}

// summarizeSast(text, {maxItems}) -> {total, counts, findings}
// From sast-findings.json, the file the SAST action writes for this purpose:
// severity, rule, file and line only. Semgrep's own message is not in it on
// purpose (it can quote the matched code), so nothing here can leak code.
export function summarizeSast(text, { maxItems = 25 } = {}) {
  const j = JSON.parse(text);
  if (!j || typeof j !== 'object' || typeof j.total !== 'number' || !j.counts || !Array.isArray(j.findings)) {
    throw new Error('missing total/counts/findings — this does not look like a SAST findings summary');
  }
  return {
    total: j.total,
    counts: Object.fromEntries(SAST_TIERS.map((t) => [t, Number(j.counts[t] ?? 0)])),
    findings: j.findings.slice(0, maxItems).map((f) => ({
      severity: String(f.severity), rule: String(f.rule), file: f.file ?? null, line: Number.isInteger(f.line) ? f.line : null,
    })),
  };
}

// summarizeCheckSummary(text, {maxItems}) -> {passed, text, total, findings[, detail]}
// From check-summary.json, the file the format, type-check, build and PR
// title actions write (scripts/tool-findings.mjs, scripts/check-pr-title.mjs).
export function summarizeCheckSummary(text, { maxItems = 25 } = {}) {
  const j = JSON.parse(text);
  if (!j || typeof j !== 'object' || typeof j.passed !== 'boolean' || typeof j.text !== 'string') {
    throw new Error('missing passed/text — this does not look like a check summary');
  }
  const findings = Array.isArray(j.findings) ? j.findings : [];
  const out = {
    passed: j.passed,
    text: shorten(j.text, 300),
    total: Number.isInteger(j.total) ? j.total : findings.length,
    findings: findings.slice(0, maxItems).map((f) => ({
      file: f.file || null, line: Number.isInteger(f.line) ? f.line : null, rule: f.rule ? String(f.rule) : '', message: shorten(f.message ?? '', 200),
    })),
  };
  // A failed build's log tail, for the AI review to explain.
  if (typeof j.detail === 'string' && j.detail) out.detail = shorten(j.detail, 4096);
  return out;
}

export const CHECK_TITLES = {
  lint: 'Lint', format: 'Format', types: 'Type check', tests: 'Unit tests', coverage: 'Coverage', build: 'Build',
  dependencies: 'Dependency scan', image: 'Image scan', secrets: 'Secret scan', sast: 'SAST', title: 'PR title',
};

// sanitize(text) -> text that is safe to post: HTML escaped, @mentions
// defused, and markdown link/image targets dropped (so a manipulated model
// can't make the comment fetch or advertise an attacker URL).
export function sanitize(text) {
  return String(text ?? '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@(?=[A-Za-z0-9])/g, '@​')
    .replace(/\r/g, '');
}

export const cell = (text) => sanitize(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');

// checkStatuses(checks) -> {lint, tests, coverage, ... every CHECK_KEYS key}, each
// {state, text}. state: pass | warn | fail | skipped | nodata. Derived from the
// real outputs, never from the model.
export function checkStatuses(checks) {
  const out = {};
  const job = (c) => c.jobResult;
  const noData = (c) => (job(c) === 'skipped'
    ? { state: 'skipped', text: 'not run (disabled, or skipped because an earlier job failed)' }
    : { state: job(c) === 'success' ? 'warn' : 'fail', text: `no output available (job result: ${job(c) || 'unknown'}) — see that job's log` });

  const l = checks.lint;
  if (l.data) {
    const detail = l.data.total === 0 ? 'no findings' : `${l.data.total} finding(s): ${l.data.errors} error, ${l.data.warnings} warning`;
    out.lint = { state: l.data.total === 0 ? 'pass' : (job(l) === 'failure' || l.data.errors > 0 ? 'fail' : 'warn'), text: detail };
  } else out.lint = noData(l);

  const t = checks.tests;
  if (t.data) {
    out.tests = {
      state: t.data.failed > 0 || job(t) === 'failure' ? 'fail' : 'pass',
      text: `${t.data.passed} passed, ${t.data.failed} failed, ${t.data.skipped} skipped (${t.data.total} total)`,
    };
  } else out.tests = noData(t);

  const c = checks.coverage;
  if (c.data) {
    out.coverage = {
      state: c.data.passed ? 'pass' : 'fail',
      text: `${c.data.lines.pct}% lines vs ${c.data.threshold}% required`,
    };
  } else out.coverage = noData(c);

  const notRun = { jobResult: 'skipped', data: null };
  const d = checks.dependencies ?? notRun;
  if (d.data) {
    const parts = DEP_SEVERITIES.filter((s) => d.data.counts[s] > 0).map((s) => `${d.data.counts[s]} ${s.toLowerCase()}`).join(', ');
    out.dependencies = d.data.total === 0
      ? { state: 'pass', text: 'no known vulnerabilities' }
      // Below-threshold findings don't fail the scan job: show them as a warning.
      : { state: job(d) === 'failure' ? 'fail' : 'warn', text: `${d.data.total} vulnerable finding(s): ${parts}` };
  } else out.dependencies = noData(d);

  const s = checks.secrets ?? notRun;
  if (s.data) {
    out.secrets = s.data.total === 0
      ? { state: 'pass', text: 'no secrets found' }
      : { state: 'fail', text: `${s.data.total} possible secret(s) found (values hidden)` };
  } else out.secrets = noData(s);

  const a = checks.sast ?? notRun;
  if (a.data) {
    const parts = SAST_TIERS.filter((t) => a.data.counts[t] > 0).map((t) => `${a.data.counts[t]} ${t.toLowerCase()}`).join(', ');
    out.sast = a.data.total === 0
      ? { state: 'pass', text: 'no findings' }
      // Findings below fail_on don't fail the job: show them as a warning.
      : { state: job(a) === 'failure' ? 'fail' : 'warn', text: `${a.data.total} finding(s): ${parts}` };
  } else out.sast = noData(a);

  // The image scan reads osv-scanner JSON, like the dependency scan.
  const im = checks.image ?? notRun;
  if (im.data) {
    const parts = DEP_SEVERITIES.filter((sv) => im.data.counts[sv] > 0).map((sv) => `${im.data.counts[sv]} ${sv.toLowerCase()}`).join(', ');
    out.image = im.data.total === 0
      ? { state: 'pass', text: 'no known vulnerabilities in the image' }
      : { state: job(im) === 'failure' ? 'fail' : 'warn', text: `${im.data.total} vulnerable finding(s) in the image: ${parts}` };
  } else out.image = noData(im);

  // check-summary.json checks: the action wrote its own one-line verdict.
  for (const key of ['format', 'types', 'build', 'title']) {
    const g = checks[key] ?? notRun;
    if (g.data) {
      out[key] = { state: g.data.passed && job(g) !== 'failure' ? 'pass' : 'fail', text: g.data.text };
    } else out[key] = noData(g);
  }
  return out;
}

export const STATE_ICON = { pass: '✅', warn: '⚠️', fail: '❌', skipped: '➖', nodata: '❓', unneeded: '⏭️' };

// ---------------------------------------------------------------------------
// Loading the checks' output files
// ---------------------------------------------------------------------------

// firstExisting(dir, names) -> {path, name} | null
function firstExisting(dir, names) {
  if (!dir || !existsSync(dir)) return null;
  for (const name of names) {
    const path = join(dir, name);
    if (existsSync(path) && statSync(path).isFile()) return { path, name };
  }
  return null;
}

function findSarif(dir) {
  if (!dir || !existsSync(dir)) return null;
  const f = readdirSync(dir).find((n) => n.endsWith('.sarif'));
  return f ? { path: join(dir, f), name: f } : null;
}

// loadCheck(label, jobResult, file, parse) -> {jobResult, data, error}
function loadCheck(jobResult, file, parse) {
  if (!file) return { jobResult, data: null, error: null };
  try {
    return { jobResult, data: parse(readFileSync(file.path, 'utf8'), file.name), error: null };
  } catch (e) {
    return { jobResult, data: null, error: `could not parse ${file.name}: ${e.message}` };
  }
}

// The files each check's composite action uploads, in preference order.
const TEST_FILES = ['jest-results.json', 'vitest-results.json', 'pytest-results.xml', 'flutter-results.xml', 'unity-results.xml'];
const COVERAGE_FILES = ['lcov.info', 'coverage-summary.json', 'coverage.xml'];
const SUMMARY_FILE = ['check-summary.json'];

// loadChecks({results, dirs, threshold, changedFiles}) ->
//   {lint, tests, ... every CHECK_KEYS key}, each {jobResult, data, error}
// results: each job's result (success | failure | cancelled | skipped).
// dirs: where each check's downloaded artifact lives (a missing dir is fine:
// the check then has no data, and its status says so).
export function loadChecks({ results, dirs, threshold, changedFiles = [] }) {
  return {
    lint: loadCheck(results.lint, findSarif(dirs.lint), (t) => summarizeLint(t)),
    tests: loadCheck(results.tests, firstExisting(dirs.tests, TEST_FILES), (t, n) => summarizeTests(t, n)),
    coverage: loadCheck(results.coverage, firstExisting(dirs.coverage, COVERAGE_FILES), (t) => summarizeCoverage(t, threshold, { changedFiles })),
    dependencies: loadCheck(results.dependencies, firstExisting(dirs.dependencies, ['osv-results.json']), (t) => summarizeDependencies(t)),
    secrets: loadCheck(results.secrets, findSarif(dirs.secrets), (t) => summarizeSecrets(t)),
    sast: loadCheck(results.sast, firstExisting(dirs.sast, ['sast-findings.json']), (t) => summarizeSast(t)),
    format: loadCheck(results.format, firstExisting(dirs.format, SUMMARY_FILE), (t) => summarizeCheckSummary(t)),
    types: loadCheck(results.types, firstExisting(dirs.types, SUMMARY_FILE), (t) => summarizeCheckSummary(t)),
    build: loadCheck(results.build, firstExisting(dirs.build, SUMMARY_FILE), (t) => summarizeCheckSummary(t)),
    image: loadCheck(results.image, firstExisting(dirs.image, ['osv-results.json']), (t) => summarizeDependencies(t)),
    title: loadCheck(results.title, firstExisting(dirs.title, SUMMARY_FILE), (t) => summarizeCheckSummary(t)),
  };
}

// ---------------------------------------------------------------------------
// Blocking decision (CI Result)
// ---------------------------------------------------------------------------

// Table order: code quality, tests and build, then the scans, then the title.
export const CHECK_KEYS = ['lint', 'format', 'types', 'tests', 'coverage', 'build', 'dependencies', 'image', 'secrets', 'sast', 'title'];

// The checks added after the first six (v1.5.0). A caller that passes the
// older flags only has these off (see llm-review.mjs's enabledFromEnv).
export const LATER_KEYS = ['sast', 'format', 'types', 'build', 'image', 'title'];

// Opt-in checks (all default off): their table row is shown only when the
// check is turned on, so a repo that uses none of them sees the same table as
// before they existed.
export const OPT_IN_KEYS = ['format', 'types', 'build', 'image', 'title'];

// The env-var prefix each check's workflow inputs use: <PREFIX>_ENABLED,
// <PREFIX>_RESULT and <PREFIX>_DIR (read by ci-result.mjs and llm-review.mjs).
export const ENV_PREFIX = {
  lint: 'LINT', tests: 'UNIT_TEST', coverage: 'COVERAGE', dependencies: 'DEPENDENCY_SCAN', secrets: 'SECRET_SCAN', sast: 'SAST',
  format: 'FORMAT_CHECK', types: 'TYPE_CHECK', build: 'BUILD_CHECK', image: 'IMAGE_SCAN', title: 'PR_TITLE',
};

// The checks enable_skip_unchanged may skip on a PR that changes only
// skip-listed files: the ones that read only code. The scans (secret,
// dependency, SAST, image) and the PR title check are never skipped.
export const SKIPPABLE_KEYS = ['lint', 'format', 'types', 'tests', 'coverage', 'build'];

export const UNNEEDED_TEXT = 'not needed: only skip-listed files changed (docs, images, …)';

// isUnneeded(key, result, unneeded) -> true when this check was skipped on
// purpose because the PR changed only skip-listed files. Only a 'skipped'
// result counts: a check that ran anyway is judged by its result.
export function isUnneeded(key, result, unneeded) {
  return Boolean(unneeded) && SKIPPABLE_KEYS.includes(key) && result === 'skipped';
}

// gate({validate, checks, unneeded}) -> {passed, problems: [{check, text}]}
// validate: the validate-inputs job's result.
// checks: {lint: {enabled, result}, ...} with each job's result.
// unneeded: true when enable_skip_unchanged found a skip-listed-only PR.
// Decided from job results only, never from parsed output or an LLM: every
// enabled check must have succeeded. A disabled check is ignored. An enabled
// check that was skipped did not run (an earlier job failed), so it blocks,
// unless it was skipped on purpose as not needed (isUnneeded).
export function gate({ validate, checks, unneeded = false }) {
  const problems = [];
  if (validate !== 'success') {
    const what = validate === 'skipped' ? 'did not run' : `result: ${validate || 'unknown'}`;
    problems.push({ check: 'validate', text: `Validate inputs ${what}, so no check could run. See that job's log.` });
  }
  for (const key of CHECK_KEYS) {
    const c = checks[key];
    if (!c?.enabled || c.result === 'success') continue;
    if (isUnneeded(key, c.result, unneeded)) continue;
    problems.push({ check: key, text: whyNotPassed(key, c.result, checks) });
  }
  return { passed: problems.length === 0, problems };
}

// row({enabled, status, problem, hasData, unneeded}) -> {state, icon, text}
// What one check's table row shows. `status` comes from the parsed output
// (checkStatuses); `problem` is the gate's reason when the check blocks;
// `hasData` says whether the check's output file was found and parsed;
// `unneeded` says it was skipped on purpose (isUnneeded).
export function row({ enabled, status, problem, hasData, unneeded = false }) {
  if (!enabled) return { state: 'skipped', icon: STATE_ICON.skipped, text: 'turned off' };
  if (unneeded && !problem) return { state: 'unneeded', icon: STATE_ICON.unneeded, text: UNNEEDED_TEXT };
  if (!problem) return { state: status.state, icon: STATE_ICON[status.state] ?? STATE_ICON.pass, text: status.text };
  // Blocking: always ❌. Keep the parsed detail when there is some (e.g.
  // "4 passed, 1 failed"), otherwise say why the job did not pass.
  const text = hasData && status.state === 'fail' ? status.text
    : hasData ? `${status.text} — but the job ${problem.text}`
      : problem.text;
  return { state: 'fail', icon: STATE_ICON.fail, text };
}

// blockingStatuses(data, enabled) -> checkStatuses(data), with each row
// worded exactly as the CI Result table words it: a turned-off check says
// so, and a turned-on check that did not pass is ❌ with the reason (e.g.
// coverage "did not run because Unit tests did not pass"). Used by the AI
// review comment, so it never reads milder than the check that blocks.
// enabled: {lint: bool, ...}; without it, the plain checkStatuses(data).
// unneeded: true when the PR changed only skip-listed files (see gate()).
export function blockingStatuses(data, enabled, { unneeded = false } = {}) {
  const statuses = checkStatuses(data);
  if (!enabled) return statuses;
  const checks = Object.fromEntries(CHECK_KEYS.map((k) => [k, { enabled: Boolean(enabled[k]), result: data[k]?.jobResult ?? '' }]));
  // validate-inputs passed, or no check would have run to be reviewed.
  const { problems } = gate({ validate: 'success', checks, unneeded });
  const out = {};
  for (const key of CHECK_KEYS) {
    const r = row({
      enabled: checks[key].enabled, status: statuses[key], problem: problems.find((p) => p.check === key),
      hasData: Boolean(data[key]?.data), unneeded: isUnneeded(key, checks[key].result, unneeded),
    });
    out[key] = { state: r.state, text: r.text };
  }
  return out;
}

// whyNotPassed(key, result, checks) -> one plain sentence for the table.
export function whyNotPassed(key, result, checks) {
  if (result === 'failure') return "failed — see that job's summary and log";
  if (result === 'cancelled') return 'was cancelled';
  if (result === 'skipped') {
    // Coverage reads the unit-test job's output, so it never runs after a
    // test failure; name the real cause instead of a bare "skipped".
    if (key === 'coverage' && checks.tests?.result !== 'success') return 'did not run because Unit tests did not pass';
    return 'did not run (an earlier job failed)';
  }
  return `did not pass (job result: ${result || 'unknown'})`;
}

// ---------------------------------------------------------------------------
// PR comment
// ---------------------------------------------------------------------------

// upsertComment(markdown, {marker, repo, prNumber, token, apiUrl, fetchImpl})
//   -> {action: 'created'|'updated', id}. Finds this workflow's own comment by
// its hidden marker and edits it, so each PR keeps one comment per marker.
// Throws on API failure; callers turn that into a warning, because the same
// text is always in the job summary too.
export async function upsertComment(markdown, { marker, repo, prNumber, token, apiUrl = 'https://api.github.com', fetchImpl = globalThis.fetch }) {
  if (!marker) throw new Error('upsertComment needs a marker');
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json',
  };
  const call = async (method, path, body) => {
    const res = await fetchImpl(`${apiUrl}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub API ${method} ${path} returned HTTP ${res.status}: ${scrub(text, token).slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  let existing = null;
  for (let page = 1; page <= 10 && !existing; page += 1) {
    const comments = await call('GET', `/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`);
    // Only our own bot's comment: a human quoting the marker must not be edited.
    existing = comments.find((c) => c.body?.includes(marker) && c.user?.login === 'github-actions[bot]') ?? null;
    if (comments.length < 100) break;
  }
  if (existing) {
    await call('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body: markdown });
    return { action: 'updated', id: existing.id };
  }
  const created = await call('POST', `/repos/${repo}/issues/${prNumber}/comments`, { body: markdown });
  return { action: 'created', id: created.id };
}
