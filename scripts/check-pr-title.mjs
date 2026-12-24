#!/usr/bin/env node
// scripts/check-pr-title.mjs
//
// Checks a pull request title against the Conventional Commits format,
//   <type>[(<scope>)][!]: <subject>     e.g. "feat(cart): add a tax option"
// which squash-merge commit messages, changelogs and the Notion ticket
// comment's "Type of change" read. Used by .github/actions/pr-title/, and
// unit-tested in tests/test_check-pr-title.mjs.
//
// Usage:
//   node check-pr-title.mjs <title-file> <types> <out.json>
//
// The title is read from a file, never from argv or the shell: it is
// untrusted PR content (CLAUDE.md). <types> is a comma separated allow-list.
// GitHub's own revert title ('Revert "feat: x"') is accepted as type revert.
//
// Writes {check:'pr-title', passed, text, title, type, scope, breaking,
// problems:[...]} to out.json and prints the same text. Exits 0 when the
// title is valid, 1 when it is not, 2 on a usage or read error.

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'];

// parseTypes(text) -> ['feat', ...]. Throws on an empty or malformed list.
export function parseTypes(text) {
  const types = String(text ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  if (types.length === 0) throw new Error('the types list is empty');
  for (const t of types) {
    if (!/^[a-z][a-z0-9-]*$/.test(t)) throw new Error(`invalid type '${t}': use lowercase letters, digits and '-'`);
  }
  return types;
}

// checkTitle(title, types) -> {passed, type, scope, breaking, problems}
export function checkTitle(rawTitle, types = DEFAULT_TYPES) {
  const title = String(rawTitle ?? '').replace(/\r?\n/g, ' ').trim();
  if (title === '') return { passed: false, type: null, scope: null, breaking: false, problems: ['the title is empty'] };
  if (/^Revert "/.test(title) && types.includes('revert')) {
    return { passed: true, type: 'revert', scope: null, breaking: false, problems: [] };
  }
  const m = title.match(/^([A-Za-z][\w-]*)(?:\(([^()]*)\))?(!)?(:)?(\s*)(.*)$/);
  const problems = [];
  if (!m || !m[4]) {
    problems.push(`it does not start with "<type>: " (for example "feat: add a tax option"). Allowed types: ${types.join(', ')}`);
    return { passed: false, type: null, scope: null, breaking: false, problems };
  }
  const [, type, scope, bang, , space, subject] = m;
  if (!types.includes(type)) {
    const lower = types.includes(type.toLowerCase()) ? ` (write it in lowercase: "${type.toLowerCase()}")` : '';
    problems.push(`"${type}" is not an allowed type${lower}. Allowed types: ${types.join(', ')}`);
  }
  if (scope !== undefined && !/^[\w./ -]+$/.test(scope)) {
    problems.push(`the scope "(${scope})" is empty or has characters other than letters, digits, space, '.', '/', '_' and '-'`);
  }
  if (space !== ' ') problems.push('put exactly one space after the ":"');
  if (subject.trim() === '') problems.push('the description after the ":" is empty');
  return { passed: problems.length === 0, type, scope: scope ?? null, breaking: Boolean(bang), problems };
}

// describe(result) -> one plain sentence for summaries.
export function describe(r) {
  if (r.passed) {
    return `valid Conventional Commits title (type: ${r.type}${r.scope ? `, scope: ${r.scope}` : ''}${r.breaking ? ', breaking change' : ''})`;
  }
  return `not a Conventional Commits title: ${r.problems.join('; ')}`;
}

function main(argv) {
  const [titleFile, typesText, out] = argv;
  if (!titleFile || !typesText || !out) {
    console.error('usage: check-pr-title.mjs <title-file> <types> <out.json>');
    return 2;
  }
  let title;
  let types;
  try {
    title = readFileSync(titleFile, 'utf8');
    types = parseTypes(typesText);
  } catch (e) {
    console.error(`check-pr-title: ${e.message}`);
    return 2;
  }
  const r = checkTitle(title, types);
  const text = describe(r);
  writeFileSync(out, JSON.stringify({ check: 'pr-title', passed: r.passed, text, title: title.trim().slice(0, 300), type: r.type, scope: r.scope, breaking: r.breaking, problems: r.problems, total: r.problems.length, findings: [] }, null, 2));
  console.log(text);
  return r.passed ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv.slice(2)));
}
