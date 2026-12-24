#!/usr/bin/env node
// tests/test_flutter-json-to-junit.mjs
//
// Unit tests for scripts/flutter-json-to-junit.mjs. Run directly:
//   node tests/test_flutter-json-to-junit.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeXml, firstLine, parseFlutterJson, toJunit } from '../scripts/flutter-json-to-junit.mjs';
import { parseJunit } from '../scripts/summarize-junit.mjs';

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

const BASE = '/home/runner/work/app/app';
const ev = (o) => JSON.stringify(o);

// Trimmed from a real `flutter test --file-reporter json:...` run (Flutter
// 3.47): one suite with a pass, a failure and a skip; a second suite with one
// pass; hidden "loading" pseudo-tests that succeed.
const RUN = [
  ev({ protocolVersion: '0.1.1', type: 'start', time: 0 }),
  ev({ suite: { id: 0, platform: 'vm', path: `${BASE}/test/fail_test.dart` }, type: 'suite', time: 0 }),
  ev({ test: { id: 1, name: `loading ${BASE}/test/fail_test.dart`, suiteID: 0, groupIDs: [] }, type: 'testStart', time: 0 }),
  ev({ suite: { id: 2, platform: 'vm', path: `${BASE}/test/calc_test.dart` }, type: 'suite', time: 4 }),
  ev({ test: { id: 3, name: `loading ${BASE}/test/calc_test.dart`, suiteID: 2, groupIDs: [] }, type: 'testStart', time: 4 }),
  ev({ testID: 3, result: 'success', skipped: false, hidden: true, type: 'testDone', time: 9689 }),
  ev({ test: { id: 5, name: 'adds one to input values', suiteID: 2, groupIDs: [4] }, type: 'testStart', time: 9691 }),
  ev({ testID: 1, result: 'success', skipped: false, hidden: true, type: 'testDone', time: 9694 }),
  ev({ test: { id: 8, name: 'math passes', suiteID: 0, groupIDs: [6, 7] }, type: 'testStart', time: 9694 }),
  ev({ testID: 5, result: 'success', skipped: false, hidden: false, type: 'testDone', time: 9711 }),
  ev({ testID: 8, result: 'success', skipped: false, hidden: false, type: 'testDone', time: 9719 }),
  ev({ test: { id: 9, name: 'math fails', suiteID: 0, groupIDs: [6, 7] }, type: 'testStart', time: 9720 }),
  ev({ testID: 9, error: 'Expected: <3>\n  Actual: <2>\n', stackTrace: 'test/fail_test.dart 5:25  main.<fn>.<fn>\n', isFailure: true, type: 'error', time: 9739 }),
  ev({ testID: 9, result: 'failure', skipped: false, hidden: false, type: 'testDone', time: 9740 }),
  ev({ test: { id: 10, name: 'math skipped', suiteID: 0, groupIDs: [6, 7], metadata: { skip: true, skipReason: 'not now' } }, type: 'testStart', time: 9742 }),
  ev({ testID: 10, messageType: 'skip', message: 'Skip: not now', type: 'print', time: 9743 }),
  ev({ testID: 10, result: 'success', skipped: true, hidden: false, type: 'testDone', time: 9743 }),
  ev({ success: false, type: 'done', time: 10462 }),
].join('\n');

// A test file that does not compile: its hidden loading test ends in error.
const COMPILE_ERROR = [
  ev({ protocolVersion: '0.1.1', type: 'start', time: 0 }),
  ev({ suite: { id: 0, platform: 'vm', path: `${BASE}/test/broken_test.dart` }, type: 'suite', time: 0 }),
  ev({ test: { id: 1, name: `loading ${BASE}/test/broken_test.dart`, suiteID: 0, groupIDs: [] }, type: 'testStart', time: 0 }),
  ev({ testID: 1, error: `Failed to load "${BASE}/test/broken_test.dart":\nCompilation failed: test/broken_test.dart:1:23: Error: A value of type 'String' can't be assigned to a variable of type 'int'.`, stackTrace: '', isFailure: false, type: 'error', time: 1100 }),
  ev({ testID: 1, result: 'error', skipped: false, hidden: false, type: 'testDone', time: 1107 }),
  ev({ success: false, type: 'done', time: 2000 }),
].join('\n');

test('escapeXml escapes markup and drops XML-illegal control characters', () => {
  assert.equal(escapeXml(`a<b>&"c"'d'`), 'a&lt;b&gt;&amp;&quot;c&quot;&apos;d&apos;');
  assert.equal(escapeXml('x\u0001y\tz\n'), 'xy\tz\n');
});

test('parseFlutterJson groups visible tests by suite and hides successful loading tests', () => {
  const { suites } = parseFlutterJson(RUN, BASE);
  assert.deepEqual(suites.map((s) => s.path), ['test/fail_test.dart', 'test/calc_test.dart']);
  assert.deepEqual(suites[0].cases.map((c) => [c.name, c.status]), [
    ['math passes', 'passed'],
    ['math fails', 'failed'],
    ['math skipped', 'skipped'],
  ]);
  assert.deepEqual(suites[1].cases.map((c) => [c.name, c.status]), [['adds one to input values', 'passed']]);
  assert.match(suites[0].cases[1].message, /Expected: <3>\n {2}Actual: <2>/);
  assert.match(suites[0].cases[1].message, /test\/fail_test\.dart 5:25/);
});

test('a file that fails to compile is an error case, with the absolute path stripped', () => {
  const { suites } = parseFlutterJson(COMPILE_ERROR, BASE);
  assert.equal(suites[0].cases.length, 1);
  const [c] = suites[0].cases;
  assert.equal(c.status, 'error');
  assert.equal(c.name, 'loading test/broken_test.dart');
  assert.match(c.message, /^Failed to load "test\/broken_test\.dart":/);
  assert.doesNotMatch(c.message, new RegExp(BASE));
});

test('toJunit output is read by the existing JUnit summarizer with the right totals', () => {
  const r = parseJunit(toJunit(parseFlutterJson(RUN, BASE)));
  assert.equal(r.total, 4);
  assert.equal(r.passed, 2);
  assert.equal(r.failed, 1);
  assert.equal(r.skipped, 1);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0].name, /math fails/);
  assert.match(r.failures[0].message, /Expected: <3>/);
});

test('a compile error counts as a failed test in the JUnit totals', () => {
  const r = parseJunit(toJunit(parseFlutterJson(COMPILE_ERROR, BASE)));
  assert.equal(r.total, 1);
  assert.equal(r.failed, 1);
  assert.match(r.failures[0].name, /loading test\/broken_test\.dart/);
  // The summary's message names the compiler error, not just "Failed to load".
  assert.match(r.failures[0].message, /^Failed to load "test\/broken_test\.dart": Compilation failed: .*can't be assigned/);
});

test('firstLine joins an introducing line with the next one only', () => {
  assert.equal(firstLine('Expected: <3>\n  Actual: <2>\n'), 'Expected: <3>');
  assert.equal(firstLine('\n\nFailed to load "a":\nError: boom\nmore'), 'Failed to load "a": Error: boom');
  assert.equal(firstLine('Ends with colon:'), 'Ends with colon:');
  assert.equal(firstLine(''), '');
});

test('a truncated last line (killed run) keeps the events before it', () => {
  const truncated = `${RUN.split('\n').slice(0, 11).join('\n')}\n{"testID":9,"res`;
  const { suites } = parseFlutterJson(truncated, BASE);
  assert.equal(suites.flatMap((s) => s.cases).length, 2);
});

test('input without a start event is rejected', () => {
  assert.throws(() => parseFlutterJson('not json\n{"type":"done"}', BASE), /no "start" event/);
  assert.throws(() => parseFlutterJson('', BASE), /no "start" event/);
});

test('a run with no visible tests yields an empty <testsuites>', () => {
  const r = parseJunit(toJunit(parseFlutterJson(ev({ type: 'start', time: 0 }), BASE)).replace('</testsuites>', '<testsuite name="x" tests="0" failures="0" errors="0" skipped="0"></testsuite></testsuites>'));
  assert.equal(r.total, 0);
});

test('CLI prints JUnit XML, and exits 1 on a missing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flutter-junit-'));
  writeFileSync(join(dir, 'r.json'), RUN);
  const script = fileURLToPath(new URL('../scripts/flutter-json-to-junit.mjs', import.meta.url));
  const xml = execFileSync('node', [script, join(dir, 'r.json'), BASE], { encoding: 'utf8' });
  assert.match(xml, /^<\?xml version="1\.0" encoding="utf-8"\?>/);
  assert.match(xml, /<testsuite name="test\/fail_test\.dart" tests="3" failures="1" errors="0" skipped="1">/);
  assert.throws(() => execFileSync('node', [script, join(dir, 'missing.json'), BASE], { stdio: 'pipe' }));
});

if (failures === 0) {
  console.log('All tests passed.');
  process.exit(0);
} else {
  console.log(`${failures} test(s) failed.`);
  process.exit(1);
}
