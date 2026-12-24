#!/usr/bin/env node
// scripts/ci-result.mjs
//
// The "CI Result" job: one table for every check of the run, and one
// pass/fail that a repo can mark as its single required status check. Used by
// .github/actions/ci-result/action.yml; unit-tested in tests/test_ci-result.mjs.
//
// Usage (all configuration comes from environment variables):
//   node ci-result.mjs render         writes ci-result.md / ci-result.json to
//                                     OUTPUT_DIR and passed=true|false to
//                                     $GITHUB_OUTPUT. Exits 0 either way.
//   node ci-result.mjs post <file>    creates or updates the marked PR comment.
//
// The pass/fail comes from the jobs' results only (scripts/check-results.mjs
// gate()): every enabled check must have succeeded. The parsed output files
// only add detail to the table, so a missing or unreadable file can never
// flip the result. The AI review is advisory and is not part of it.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CHECK_KEYS, CHECK_TITLES, ENV_PREFIX, OPT_IN_KEYS, cell, checkStatuses, gate, isUnneeded, loadChecks, row, upsertComment,
} from './check-results.mjs';

// row() lives in check-results.mjs (the AI review words its table the same
// way); re-exported for existing callers and tests.
export { row };

export const RESULT_MARKER = '<!-- central-ci-result -->';

// renderResult({validate, checks, data, meta, unneeded}) -> {markdown, passed, problems}
// checks: {lint: {enabled, result}, ...}; data: loadChecks() output.
// unneeded: true when the PR changed only skip-listed files.
export function renderResult({ validate, checks, data, meta = {}, unneeded = false }) {
  const decision = gate({ validate, checks, unneeded });
  const statuses = checkStatuses(data);
  const enabledKeys = CHECK_KEYS.filter((k) => checks[k]?.enabled);
  const unneededKeys = enabledKeys.filter((k) => isUnneeded(k, checks[k].result, unneeded));
  const failing = decision.problems.filter((p) => p.check !== 'validate');

  let heading;
  if (decision.passed && enabledKeys.length === 0) heading = '## ✅ CI Result: no checks are turned on';
  else if (decision.passed && unneededKeys.length > 0) {
    const ran = enabledKeys.length - unneededKeys.length;
    heading = `## ✅ CI Result: ${ran} blocking check(s) passed, ${unneededKeys.length} not needed (only skip-listed files changed)`;
  } else if (decision.passed) heading = `## ✅ CI Result: all ${enabledKeys.length} blocking check(s) passed`;
  else if (failing.length === 0) heading = '## ❌ CI Result: the checks could not run';
  else heading = `## ❌ CI Result: ${failing.length} of ${enabledKeys.length} blocking check(s) did not pass`;

  const lines = [RESULT_MARKER, heading, ''];
  const validateProblem = decision.problems.find((p) => p.check === 'validate');
  if (validateProblem) lines.push(`> ${cell(validateProblem.text)}`, '');
  lines.push('| Check | Result | Details |', '|---|---|---|');
  for (const key of CHECK_KEYS) {
    if (OPT_IN_KEYS.includes(key) && !checks[key]?.enabled) continue; // an unused opt-in check gets no row
    const problem = decision.problems.find((p) => p.check === key);
    const r = row({
      enabled: Boolean(checks[key]?.enabled), status: statuses[key], problem,
      hasData: Boolean(data[key]?.data), unneeded: isUnneeded(key, checks[key]?.result, unneeded),
    });
    lines.push(`| ${CHECK_TITLES[key]} | ${r.icon} | ${cell(r.text)} |`);
  }
  lines.push(
    '',
    '<sub>Passes only when every turned-on check passed. ⚠️ means the check passed with findings below its blocking level. '
      + `The AI review is advisory and not part of this result.${meta.sha ? ` Commit \`${String(meta.sha).slice(0, 7)}\`.` : ''}</sub>`,
  );
  return { markdown: lines.join('\n'), passed: decision.passed, problems: decision.problems };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const fail = (message) => {
  console.error(`::error::${message}`);
  process.exit(1);
};

function boolEnv(name) {
  const v = process.env[name];
  if (v !== 'true' && v !== 'false') fail(`${name} must be 'true' or 'false', got '${v ?? ''}'`);
  return v === 'true';
}

function runRender() {
  const outDir = process.env.OUTPUT_DIR;
  if (!outDir) fail('OUTPUT_DIR is not set');
  const threshold = Number(process.env.COVERAGE_THRESHOLD);
  if (Number.isNaN(threshold)) fail(`COVERAGE_THRESHOLD must be a number, got '${process.env.COVERAGE_THRESHOLD ?? ''}'`);

  const checks = {};
  const results = {};
  const dirs = {};
  for (const key of CHECK_KEYS) {
    const p = ENV_PREFIX[key];
    // A check added after SAST is off when its flag is not set at all; a set
    // flag must still be exactly true or false.
    const unsetIsOff = OPT_IN_KEYS.includes(key) && (process.env[`${p}_ENABLED`] ?? '') === '';
    checks[key] = { enabled: unsetIsOff ? false : boolEnv(`${p}_ENABLED`), result: process.env[`${p}_RESULT`] ?? '' };
    results[key] = checks[key].result;
    dirs[key] = process.env[`${p}_DIR`];
  }
  const data = loadChecks({ results, dirs, threshold });
  for (const [name, c] of Object.entries(data)) {
    // Detail only: the result never depends on these files.
    if (c.error) console.log(`::warning::${name}: ${c.error}`);
  }

  // Empty means enable_skip_unchanged was off or not a PR: nothing skipped.
  const skippedUnchanged = process.env.SKIPPED_UNCHANGED ?? '';
  if (!['', 'true', 'false'].includes(skippedUnchanged)) fail(`SKIPPED_UNCHANGED must be 'true', 'false' or empty, got '${skippedUnchanged}'`);
  const { markdown, passed, problems } = renderResult({
    validate: process.env.VALIDATE_RESULT ?? '', checks, data, meta: { sha: process.env.HEAD_SHA },
    unneeded: skippedUnchanged === 'true',
  });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'ci-result.md'), markdown);
  writeFileSync(join(outDir, 'ci-result.json'), JSON.stringify({ passed, problems }, null, 2));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `passed=${passed}\n`);
  for (const p of problems) {
    console.log(`::error::${p.check === 'validate' ? 'Validate inputs' : CHECK_TITLES[p.check]}: ${p.text}`);
  }
  console.log(passed ? 'CI Result: passed.' : `CI Result: ${problems.length} problem(s).`);
}

async function runPost(file) {
  if (!file || !existsSync(file)) fail(`markdown file '${file ?? ''}' not found`);
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = process.env.PR_NUMBER;
  const token = process.env.GITHUB_TOKEN;
  if (!repo || !/^\d+$/.test(prNumber ?? '') || !token) fail('post needs GITHUB_REPOSITORY, PR_NUMBER (digits) and GITHUB_TOKEN');
  try {
    const r = await upsertComment(readFileSync(file, 'utf8'), {
      marker: RESULT_MARKER, repo, prNumber, token, apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
    });
    console.log(`PR comment ${r.action} (id ${r.id}).`);
  } catch (e) {
    // The same table is in the job summary, so a comment that can't be
    // posted (fork PR, read-only token) is a warning, not a failure.
    console.log(`::warning::could not post the CI Result comment: ${e.message}. The result is in the job summary. Does the calling job grant pull-requests: write? (PRs from forks get a read-only token.)`);
  }
}

async function main() {
  const [, , mode, arg] = process.argv;
  if (mode === 'render') runRender();
  else if (mode === 'post') await runPost(arg);
  else fail('usage: node ci-result.mjs render | post <markdown-file>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => fail(`unexpected error: ${e.message}`));
}
