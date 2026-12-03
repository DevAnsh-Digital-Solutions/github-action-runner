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
import { classify, parseGlobs, summaryLines } from '../scripts/changed-files.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/changed-files.mjs', import.meta.url));
// Keep in step with skip_unchanged_paths' default in central-ci.yml.
const DEFAULTS = parseGlobs('*.md,*.mdx,*.rst,docs/**,LICENSE,LICENSE.*,CODEOWNERS,.github/ISSUE_TEMPLATE/**,*.png,*.jpg,*.jpeg,*.gif,*.webp');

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

test('classify: nested markdown and a licence variant match', () => {
  assert.equal(classify(['packages/api/CHANGELOG.md', 'LICENSE.txt', '.github/ISSUE_TEMPLATE/bug.yml'], DEFAULTS).skip, true);
});

test('classify: docs/** only matches the top-level docs folder', () => {
  assert.equal(classify(['src/docs/build.py'], DEFAULTS).skip, false);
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
