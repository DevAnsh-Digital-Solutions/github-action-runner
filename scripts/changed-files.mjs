// scripts/changed-files.mjs
//
// Decides whether a pull request changed only files on the skip list
// (docs, images, licence ...), so the reusable workflow can skip lint,
// unit tests and coverage for it (enable_skip_unchanged).
//
// The safe direction is always "run everything": an empty file list, a file
// not on the skip list, or a list that could not be read all mean skip=false.
//
// CLI: node changed-files.mjs decide <nul-separated-file-list>
//   env SKIP_PATHS: comma or newline separated globs (same syntax as
//   llm_exclude_paths). Writes skip=true|false and changed=<count> to
//   $GITHUB_OUTPUT and a short summary to $GITHUB_STEP_SUMMARY.
//   File names come from the PR and are untrusted: they are only matched and
//   printed escaped, never run.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { globToRegExp } from './llm-review.mjs';
import { cell } from './check-results.mjs';

// parseGlobs(text) -> ['docs/**', '*.md', ...]
export function parseGlobs(text) {
  return String(text ?? '').split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
}

// classify(files, globs) -> {skip, skipListed, others}
// skip is true only when at least one file changed and every one of them
// matches a skip-list glob.
export function classify(files, globs) {
  const res = globs.map(globToRegExp);
  const skipListed = [];
  const others = [];
  for (const f of files) (res.some((r) => r.test(f)) ? skipListed : others).push(f);
  return { skip: files.length > 0 && others.length === 0, skipListed, others };
}

// summaryLines({skip, skipListed, others}, maxListed) -> markdown lines.
export function summaryLines(result, maxListed = 20) {
  const total = result.skipListed.length + result.others.length;
  const lines = [];
  if (result.skip) {
    lines.push(`### Skip unchanged: lint, unit tests and coverage skipped`,
      '', `All ${total} changed file(s) are on the skip list (\`skip_unchanged_paths\`):`, '');
    const listed = result.skipListed.slice(0, maxListed).map((f) => `- \`${cell(f).replace(/`/g, '')}\``);
    lines.push(...listed);
    if (result.skipListed.length > maxListed) lines.push(`- …and ${result.skipListed.length - maxListed} more`);
  } else if (total === 0) {
    lines.push('### Skip unchanged: every check runs', '', 'No changed files were found, so nothing is skipped.');
  } else {
    lines.push('### Skip unchanged: every check runs', '',
      `${result.others.length} of ${total} changed file(s) are not on the skip list, for example \`${cell(result.others[0]).replace(/`/g, '')}\`.`);
  }
  return lines;
}

function writeOutputs(skip, changed) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `skip=${skip}\nchanged=${changed}\n`);
}

function runDecide(listFile) {
  if (!listFile || !existsSync(listFile)) {
    console.error(`::error::changed-file list '${listFile ?? ''}' not found`);
    process.exit(1);
  }
  const files = readFileSync(listFile, 'utf8').split('\0').filter(Boolean);
  const globs = parseGlobs(process.env.SKIP_PATHS);
  if (globs.length === 0) console.log('::notice::skip_unchanged_paths is empty, so no PR can skip checks.');
  const result = classify(files, globs);
  writeOutputs(result.skip, files.length);
  const lines = summaryLines(result);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, arg] = process.argv;
  if (mode === 'decide') runDecide(arg);
  else {
    console.error(`::error::unknown mode '${mode ?? ''}'. Usage: changed-files.mjs decide <file-list>`);
    process.exit(1);
  }
}
