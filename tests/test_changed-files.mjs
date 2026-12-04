// tests/test_changed-files.mjs
//
// Unit tests for scripts/changed-files.mjs. Run directly:
//   node tests/test_changed-files.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SKIP_PATHS, classify, inTestFolder, parseGlobs, summaryLines } from '../scripts/changed-files.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/changed-files.mjs', import.meta.url));
const WORKFLOW = fileURLToPath(new URL('../.github/workflows/central-ci.yml', import.meta.url));
const DEFAULTS = parseGlobs(DEFAULT_SKIP_PATHS);

let failures = 0;
let count = 0;
function test(name, fn) {
  count += 1;
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL: ${name}`);
    console.log(`  ${err.message}`);
  }
}

test('parseGlobs: commas and newlines, blanks dropped', () => {
  assert.deepEqual(parseGlobs('a, b\n\nc,'), ['a', 'b', 'c']);
  assert.deepEqual(parseGlobs(undefined), []);
});

test('classify: docs-only PR skips', () => {
  const r = classify(['README.md', 'docs/setup/install.md', 'docs/img/arch.png', 'LICENSE'], DEFAULTS);
  assert.equal(r.skip, true);
  assert.equal(r.others.length, 0);
});

test('classify: one code file means every check runs', () => {
  const r = classify(['README.md', 'src/app.py'], DEFAULTS);
  assert.equal(r.skip, false);
  assert.deepEqual(r.others, ['src/app.py']);
});

test('classify: no changed files never skips', () => {
  assert.equal(classify([], DEFAULTS).skip, false);
});

test('classify: an empty skip list never skips', () => {
  assert.equal(classify(['README.md'], []).skip, false);
});

test('classify: dependency and CI files are not on the default list', () => {
  for (const f of ['requirements.txt', 'package.json', 'uv.lock', '.github/workflows/ci.yml', 'pyproject.toml', 'notes.txt', 'logo.svg']) {
    assert.equal(classify([f], DEFAULTS).skip, false, f);
  }
});

test('default list: matches the skip_unchanged_paths default in central-ci.yml', () => {
  const m = readFileSync(WORKFLOW, 'utf8').match(/\n {6}skip_unchanged_paths:\r?\n[\s\S]*?default: '([^']*)'/);
  assert.ok(m, 'skip_unchanged_paths default not found');
  assert.equal(m[1], DEFAULT_SKIP_PATHS);
});

test('classify: root docs, docs/ markdown and images, licence and templates skip', () => {
  const files = ['README.md', 'CHANGELOG.md', 'LICENSE.txt', 'CODEOWNERS', '.github/CODEOWNERS', '.github/ISSUE_TEMPLATE/bug.yml',
    '.github/pull_request_template.md', 'docs/guide/setup.rst', 'docs/img/arch.webp'];
  assert.equal(classify(files, DEFAULTS).skip, true);
});

test('classify: code, data and lockfiles under docs/ run every check', () => {
  for (const f of ['docs/examples/app.ts', 'docs/package-lock.json', 'docs/conf.py', 'docs/requirements.txt', 'docs/Makefile']) {
    assert.equal(classify(['README.md', f], DEFAULTS).skip, false, f);
  }
});

test('classify: markdown and images outside the root and docs/ run every check', () => {
  for (const f of ['src/locales/en.md', 'src/assets/logo.png', 'packages/api/CHANGELOG.md', 'app/static/hero.jpg', 'src/docs/build.py']) {
    assert.equal(classify([f], DEFAULTS).skip, false, f);
  }
});

test('classify: test folders never skip, even when the list matches them', () => {
  for (const f of ['tests/fixtures/expected.md', 'tests/__snapshots__/a.png', 'docs/tests/x.md', 'src/__tests__/README.md', 'spec/data.md', 'pkg/testdata/in.md']) {
    assert.equal(classify([f], DEFAULTS).skip, false, f);
  }
  // A custom list that names the fixture outright still runs everything.
  const r = classify(['tests/fixtures/expected.md'], parseGlobs('**/*.md,tests/**'));
  assert.equal(r.skip, false);
  assert.deepEqual(r.forced, ['tests/fixtures/expected.md']);
});

test('inTestFolder: folders only, case ignored, not the file name', () => {
  assert.equal(inTestFolder('Tests/a.md'), true);
  assert.equal(inTestFolder('test.md'), false);
  assert.equal(inTestFolder('docs/testing.md'), false);
  assert.equal(inTestFolder('src/contest/a.md'), false);
});

test('globs: a leading / anchors at the repo root', () => {
  assert.equal(classify(['README.md'], parseGlobs('/*.md')).skip, true);
  assert.equal(classify(['docs/a.md'], parseGlobs('/*.md')).skip, false);
  // Without the /, a pattern with no other / still matches at any depth.
  assert.equal(classify(['docs/a.md'], parseGlobs('*.md')).skip, true);
});

test('summaryLines: lists skipped files, caps the list, escapes backticks', () => {
  const many = Array.from({ length: 25 }, (_, i) => `docs/p${i}.md`);
  const lines = summaryLines(classify([...many, 'a`b.md'], DEFAULTS)).join('\n');
  assert.match(lines, /lint, unit tests and coverage skipped/);
  assert.match(lines, /…and 6 more/);
  assert.ok(!lines.includes('a`b'));
});

test('summaryLines: names a file that forces a full run', () => {
  assert.match(summaryLines(classify(['README.md', 'src/x.ts'], DEFAULTS)).join('\n'), /1 of 2 .*`src\/x\.ts`/);
});

test('summaryLines: says when a test folder forced the full run', () => {
  const text = summaryLines(classify(['README.md', 'tests/fixtures/a.md'], parseGlobs('**/*.md'))).join('\n');
  assert.match(text, /in a test folder/);
  assert.match(text, /tests\/fixtures\/a\.md/);
});

test('CLI decide: writes skip and changed to GITHUB_OUTPUT', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-'));
  const list = join(dir, 'files');
  const out = join(dir, 'out');
  writeFileSync(list, 'README.md\0docs/a.md\0');
  writeFileSync(out, '');
  const r = spawnSync(process.execPath, [SCRIPT, 'decide', list], { env: { ...process.env, SKIP_PATHS: DEFAULTS.join(','), GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(out, 'utf8'), 'skip=true\nchanged=2\n');

  writeFileSync(list, 'README.md\0src/main.py\0');
  writeFileSync(out, '');
  spawnSync(process.execPath, [SCRIPT, 'decide', list], { env: { ...process.env, SKIP_PATHS: DEFAULTS.join(','), GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '' }, encoding: 'utf8' });
  assert.equal(readFileSync(out, 'utf8'), 'skip=false\nchanged=2\n');
});

test('CLI decide: a missing list file is a hard error', () => {
  const r = spawnSync(process.execPath, [SCRIPT, 'decide', '/no/such/file'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not found/);
});

if (failures > 0) {
  console.log(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log(`\nAll ${count} tests passed`);
