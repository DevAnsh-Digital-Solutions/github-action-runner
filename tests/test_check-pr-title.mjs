#!/usr/bin/env node
// tests/test_check-pr-title.mjs
//
// Unit tests for scripts/check-pr-title.mjs. Run directly:
//   node tests/test_check-pr-title.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TYPES, checkTitle, describe, parseTypes } from '../scripts/check-pr-title.mjs';

let failures = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL: ${name}`);
    console.log(`  ${err.message}`);
  }
}

test('accepts plain, scoped, breaking and ticket-tagged titles', () => {
  for (const t of ['feat: add a tax option', 'fix(cart): round totals', 'refactor!: drop the v1 API', 'feat(api)!: new auth', 'feat: [TASK-4] Add a tax option to the cart total', 'chore(deps/dev): bump ruff']) {
    assert.equal(checkTitle(t).passed, true, t);
  }
  const r = checkTitle('feat(api)!: new auth');
  assert.equal(r.type, 'feat');
  assert.equal(r.scope, 'api');
  assert.equal(r.breaking, true);
});

test("accepts GitHub's revert title", () => {
  assert.equal(checkTitle('Revert "feat: add a tax option"').passed, true);
  assert.equal(checkTitle('Revert "feat: x"', ['feat']).passed, false);
});

test('rejects a title with no type prefix', () => {
  const r = checkTitle('Add a tax option');
  assert.equal(r.passed, false);
  assert.match(r.problems[0], /does not start with "<type>: "/);
});

test('rejects unknown and wrong-case types, naming the fix', () => {
  assert.match(checkTitle('feature: x').problems[0], /"feature" is not an allowed type/);
  assert.match(checkTitle('Feat: x').problems[0], /write it in lowercase: "feat"/);
});

test('rejects bad spacing, empty subject and empty scope', () => {
  assert.match(checkTitle('feat:add x').problems.join(), /exactly one space/);
  assert.match(checkTitle('feat:  add x').problems.join(), /exactly one space/);
  assert.match(checkTitle('feat: ').problems.join(), /description after the ":" is empty/);
  assert.match(checkTitle('feat(): x').problems.join(), /scope "\(\)" is empty/);
  assert.equal(checkTitle('').passed, false);
  assert.equal(checkTitle('   ').passed, false);
});

test('custom type list', () => {
  assert.deepEqual(parseTypes(' feat , fix,hotfix '), ['feat', 'fix', 'hotfix']);
  assert.equal(checkTitle('hotfix: x', ['hotfix']).passed, true);
  assert.equal(checkTitle('feat: x', ['hotfix']).passed, false);
  assert.throws(() => parseTypes(''), /empty/);
  assert.throws(() => parseTypes('feat,Fix'), /invalid type 'Fix'/);
  assert.throws(() => parseTypes('feat;rm'), /invalid type/);
  assert.ok(DEFAULT_TYPES.includes('feat') && DEFAULT_TYPES.includes('revert'));
});

test('describe words both outcomes', () => {
  assert.match(describe(checkTitle('fix(ui)!: x')), /type: fix, scope: ui, breaking change/);
  assert.match(describe(checkTitle('nope')), /^not a Conventional Commits title: /);
});

test('CLI: reads the title from a file, writes JSON, exit code says the verdict', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prt-'));
  const script = fileURLToPath(new URL('../scripts/check-pr-title.mjs', import.meta.url));
  // Shell metacharacters in the title are just text.
  writeFileSync(join(dir, 't1'), 'feat: $(rm -rf ~) `id`\n');
  let r = spawnSync('node', [script, join(dir, 't1'), DEFAULT_TYPES.join(','), join(dir, 'o.json')], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  const j = JSON.parse(readFileSync(join(dir, 'o.json'), 'utf8'));
  assert.equal(j.check, 'pr-title');
  assert.equal(j.passed, true);
  writeFileSync(join(dir, 't2'), 'update stuff');
  r = spawnSync('node', [script, join(dir, 't2'), 'feat,fix', join(dir, 'o.json')], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'o.json'), 'utf8')).passed, false);
  r = spawnSync('node', [script, join(dir, 'missing'), 'feat', join(dir, 'o.json')], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  r = spawnSync('node', [script, join(dir, 't1'), 'Bad Type', join(dir, 'o.json')], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});

if (failures === 0) {
  console.log('All tests passed.');
  process.exit(0);
} else {
  console.log(`${failures} test(s) failed.`);
  process.exit(1);
}
