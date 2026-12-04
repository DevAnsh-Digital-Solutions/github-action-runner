// scripts/changed-files.mjs
//
// Decides whether a pull request changed only files on the skip list
// (docs, images, licence ...), so the reusable workflow can skip lint,
// unit tests and coverage for it (enable_skip_unchanged).
//
// The safe direction is always "run everything": an empty file list, a file
// not on the skip list, or a list that could not be read all mean skip=false.
// A file inside a test folder (NEVER_SKIP_DIRS) always means skip=false, even
// when a custom skip list matches it: fixtures and snapshots are test input.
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

// The skip-list default (skip_unchanged_paths in central-ci.yml). Kept here
// too so the tests check the real default; keep the two in step.
export const DEFAULT_SKIP_PATHS = [
  '/*.md', '/*.mdx', '/*.rst', '/LICENSE', '/LICENSE.*', '/CODEOWNERS', '.github/CODEOWNERS',
  '.github/ISSUE_TEMPLATE/**', '.github/PULL_REQUEST_TEMPLATE/**', '.github/pull_request_template.md',
  'docs/**/*.md', 'docs/**/*.mdx', 'docs/**/*.rst',
  'docs/**/*.png', 'docs/**/*.jpg', 'docs/**/*.jpeg', 'docs/**/*.gif', 'docs/**/*.webp',
].join(',');

// Folder names that hold test input. A changed file under any of them always
// runs every check, whatever skip_unchanged_paths says: a fixture or snapshot
// that is "just a .md or .png" still changes what the tests compare against.
export const NEVER_SKIP_DIRS = [
  'test', 'tests', '__tests__', 'spec', 'specs', 'fixtures', '__fixtures__', '__snapshots__', '__mocks__', 'testdata',
];

// inTestFolder(file) -> true when a folder in the path (not the file name)
// is one of NEVER_SKIP_DIRS, case ignored.
export function inTestFolder(file) {
  const dirs = file.split('/').slice(0, -1).map((d) => d.toLowerCase());
  return dirs.some((d) => NEVER_SKIP_DIRS.includes(d));
}

// classify(files, globs) -> {skip, skipListed, others, forced}
// skip is true only when at least one file changed and every one of them
// matches a skip-list glob and none is in a test folder. forced: the files
// that matched the list but run every check because of their test folder
// (they are in others too).
export function classify(files, globs) {
  const res = globs.map(globToRegExp);
  const skipListed = [];
  const others = [];
  const forced = [];
  for (const f of files) {
    const listed = res.some((r) => r.test(f));
    if (listed && inTestFolder(f)) forced.push(f);
    (listed && !inTestFolder(f) ? skipListed : others).push(f);
  }
  return { skip: files.length > 0 && others.length === 0, skipListed, others, forced };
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
      `${result.others.length} of ${total} changed file(s) are not on the skip list or are in a test folder, for example \`${cell(result.others[0]).replace(/`/g, '')}\`.`);
    const forced = result.forced ?? [];
    if (forced.length > 0) {
      lines.push('', `${forced.length} of them matched the list but sit in a test folder (${NEVER_SKIP_DIRS.join(', ')}), which always runs every check, for example \`${cell(forced[0]).replace(/`/g, '')}\`.`);
    }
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
