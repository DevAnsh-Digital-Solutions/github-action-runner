#!/usr/bin/env node
// tests/test_dart-analyze-to-sarif.mjs
//
// Unit tests for scripts/dart-analyze-to-sarif.mjs. Run directly:
//   node tests/test_dart-analyze-to-sarif.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  splitMachineLine,
  parseMachineOutput,
  toSarif,
  countLevels,
} from '../scripts/dart-analyze-to-sarif.mjs';
import { extractResults, formatMarkdownTable } from '../scripts/summarize-sarif.mjs';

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

// Real `dart analyze --format=machine` output (Dart 3.13) for a file with two
// errors and two warnings, plus an info line and progress noise.
const BASE = '/home/runner/work/app/app';
const OUTPUT = [
  'Analyzing app...',
  `ERROR|COMPILE_TIME_ERROR|RETURN_OF_INVALID_TYPE|${BASE}/lib/bad.dart|2|39|7|A value of type 'num' can't be returned from the function 'f' because it has a return type of 'int'.`,
  `ERROR|COMPILE_TIME_ERROR|ARGUMENT_TYPE_NOT_ASSIGNABLE|${BASE}/lib/bad.dart|2|43|3|The argument type 'String' can't be assigned to the parameter type 'num'. `,
  `WARNING|STATIC_WARNING|UNUSED_IMPORT|${BASE}/lib/bad.dart|1|8|9|Unused import: 'dart:io'.`,
  `WARNING|STATIC_WARNING|UNUSED_LOCAL_VARIABLE|${BASE}/lib/bad.dart|2|20|6|The value of the local variable 'unused' isn't used.`,
  `INFO|LINT|PREFER_CONST_CONSTRUCTORS|${BASE}/lib/widgets/home.dart|10|12|4|Use 'const' with the constructor to improve performance.`,
  '',
].join('\n');

test('splitMachineLine splits on | and undoes \\| and \\\\ escapes', () => {
  assert.deepEqual(splitMachineLine('a|b\\|c|d\\\\e'), ['a', 'b|c', 'd\\e']);
  assert.deepEqual(splitMachineLine('one'), ['one']);
});

test('parseMachineOutput maps severities, lowercases codes and relativizes paths', () => {
  const f = parseMachineOutput(OUTPUT, BASE);
  assert.equal(f.length, 5);
  assert.deepEqual(f[0], {
    level: 'error',
    ruleId: 'return_of_invalid_type',
    file: 'lib/bad.dart',
    line: 2,
    column: 39,
    message: "A value of type 'num' can't be returned from the function 'f' because it has a return type of 'int'.",
  });
  assert.equal(f[2].level, 'warning');
  assert.equal(f[4].level, 'note');
  assert.equal(f[4].file, 'lib/widgets/home.dart');
});

test('parseMachineOutput ignores progress text, blank lines and unknown severities', () => {
  assert.deepEqual(parseMachineOutput('Analyzing...\n\nNo issues found!\n', BASE), []);
  assert.deepEqual(parseMachineOutput(`FATAL|X|Y|${BASE}/a.dart|1|1|1|msg`, BASE), []);
  assert.deepEqual(parseMachineOutput(`ERROR|X|Y|${BASE}/a.dart|notanumber|1|1|msg`, BASE), []);
});

test('parseMachineOutput keeps an escaped pipe inside the message', () => {
  const [f] = parseMachineOutput(`WARNING|STATIC_WARNING|DEAD_CODE|${BASE}/lib/a.dart|3|1|2|Use a \\| b instead`, BASE);
  assert.equal(f.message, 'Use a | b instead');
});

test('parseMachineOutput leaves a relative path as it is', () => {
  const [f] = parseMachineOutput('ERROR|X|URI_DOES_NOT_EXIST|lib/a.dart|1|1|1|Target of URI does not exist.', BASE);
  assert.equal(f.file, 'lib/a.dart');
});

test('countLevels counts per SARIF level', () => {
  assert.deepEqual(countLevels(parseMachineOutput(OUTPUT, BASE)), { error: 2, warning: 2, note: 1, total: 5 });
  assert.deepEqual(countLevels([]), { error: 0, warning: 0, note: 0, total: 0 });
});

test('toSarif output is read by the existing SARIF summarizer', () => {
  const sarif = toSarif(parseMachineOutput(OUTPUT, BASE));
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0].tool.driver.name, 'dart analyze');
  assert.equal(sarif.runs[0].tool.driver.rules.length, 5);
  const results = extractResults(sarif, { workspace: BASE });
  assert.equal(results.length, 5);
  const table = formatMarkdownTable(results);
  assert.match(table, /\| error \| return_of_invalid_type \| lib\/bad\.dart:2 \|/);
});

test('toSarif with no findings is a valid empty run', () => {
  const sarif = toSarif([]);
  assert.deepEqual(sarif.runs[0].results, []);
  assert.equal(extractResults(sarif, { workspace: BASE }).length, 0);
});

test('CLI writes the SARIF file and prints the level counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dart-sarif-'));
  writeFileSync(join(dir, 'analyze.txt'), OUTPUT);
  const script = fileURLToPath(new URL('../scripts/dart-analyze-to-sarif.mjs', import.meta.url));
  const out = execFileSync('node', [script, join(dir, 'analyze.txt'), BASE, join(dir, 'lint.sarif')], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), { error: 2, warning: 2, note: 1, total: 5 });
  assert.equal(JSON.parse(readFileSync(join(dir, 'lint.sarif'), 'utf8')).runs[0].results.length, 5);
});

test('CLI exits 1 on a missing input file', () => {
  const script = fileURLToPath(new URL('../scripts/dart-analyze-to-sarif.mjs', import.meta.url));
  assert.throws(() => execFileSync('node', [script, '/nonexistent/analyze.txt', BASE, '/tmp/x.sarif'], { stdio: 'pipe' }));
});

if (failures === 0) {
  console.log('All tests passed.');
  process.exit(0);
} else {
  console.log(`${failures} test(s) failed.`);
  process.exit(1);
}
