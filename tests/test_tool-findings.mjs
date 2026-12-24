#!/usr/bin/env node
// tests/test_tool-findings.mjs
//
// Unit tests for scripts/tool-findings.mjs. The tool output below was
// captured from real runs (Prettier 3, TypeScript 5, ruff 0.17.8, mypy 2.5,
// pyright 1.1.414, Dart 3.13 and dotnet format 8). Run directly:
//   node tests/test_tool-findings.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSummary, formatAnnotations, formatTable, parseOutput, rel, tail } from '../scripts/tool-findings.mjs';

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

const files = (r) => r.findings.map((f) => f.file);

test('rel joins the working_dir prefix and normalizes', () => {
  assert.equal(rel('src/a.ts', 'app'), 'app/src/a.ts');
  assert.equal(rel('./src/a.ts', '.'), 'src/a.ts');
  assert.equal(rel('src\\a.cs', ''), 'src/a.cs');
  assert.equal(rel('/abs/a.py', 'app'), '/abs/a.py');
});

test('prettier: one finding per [warn] file, not the closing line', () => {
  const out = 'Checking formatting...\n[warn] src/ugly.ts\n[warn] tsconfig.json\n[warn] Code style issues found in 2 files. Run Prettier with --write to fix.\n';
  const r = parseOutput('prettier', out, 'web');
  assert.deepEqual(files(r), ['web/src/ugly.ts', 'web/tsconfig.json']);
  assert.equal(parseOutput('prettier', 'Checking formatting...\nAll matched files use Prettier code style!\n').total, 0);
});

test('ruff format: older, concise and full output styles, one finding per file', () => {
  assert.deepEqual(files(parseOutput('ruff-format', 'Would reformat: src/a.py\n1 file would be reformatted\n')), ['src/a.py']);
  const concise = 'src/pkg/ok.py:2:13: unformatted: File would be reformatted\nsrc/pkg/ugly.py:1:3: unformatted: File would be reformatted\n2 files would be reformatted, 2 files already formatted\n';
  assert.deepEqual(files(parseOutput('ruff-format', concise)), ['src/pkg/ok.py', 'src/pkg/ugly.py']);
  const full = [
    'unformatted: File would be reformatted', ' --> src/pkg/ok.py:2:13', '  |', '1 | def add(a: int, b: int) -> int:', '  -     return a+b', '2 +     return a + b', '  |', '',
    'unformatted: File would be reformatted', ' --> src/pkg/ugly.py:1:3', '  |', '  - x  =  [1,2 ,3]', '1 + x = [1, 2, 3]', '  |', '',
    '2 files would be reformatted, 2 files already formatted',
  ].join('\n');
  const r = parseOutput('ruff-format', full, 'svc');
  assert.deepEqual(files(r), ['svc/src/pkg/ok.py', 'svc/src/pkg/ugly.py']);
  assert.equal(r.findings[0].line, 2);
  // A syntax-error diagnostic's --> line is not a formatting finding.
  assert.equal(parseOutput('ruff-format', 'invalid-syntax: Expected a parameter\n --> src/syn.py:1:12\n').total, 0);
});

test('dart format: "Changed" lines only', () => {
  const r = parseOutput('dart-format', 'Changed lib/ugly.dart\nFormatted 3 files (1 changed) in 0.03 seconds.\n');
  assert.deepEqual(files(r), ['lib/ugly.dart']);
});

test('dotnet format: file, line, col and rule per diagnostic', () => {
  const out = '/src/Assets/Scripts/Calc.cs(3,1): error WHITESPACE: Fix whitespace formatting. Replace 2 characters with \'\\s\\s\\s\\s\'. [/src/Assets/Scripts/Calc.cs]\n'
    + '  Assets/Scripts/Player.cs(10,5): error FINALNEWLINE: Fix final newline. Insert \'\\n\'. [/src/x.csproj]\n';
  const r = parseOutput('dotnet-format', out, 'game', '/src');
  assert.deepEqual(files(r), ['game/Assets/Scripts/Calc.cs', 'game/Assets/Scripts/Player.cs']);
  assert.deepEqual([r.findings[0].line, r.findings[0].col, r.findings[0].rule], [3, 1, 'WHITESPACE']);
  assert.doesNotMatch(r.findings[0].message, /\[\/src/);
});

test('tsc: diagnostics with location, continuation lines, and file-less errors', () => {
  const out = "src/types.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n"
    + "src/types.ts(3,12): error TS2345: Argument of type 'X' is not assignable to parameter of type 'Y'.\n  Property 'a' is missing in type 'X'.\n"
    + "error TS5058: The specified path does not exist: 'tsconfig.json'.\n";
  const r = parseOutput('tsc', out, 'web');
  assert.equal(r.total, 3);
  assert.deepEqual([r.findings[0].file, r.findings[0].line, r.findings[0].col, r.findings[0].rule], ['web/src/types.ts', 1, 14, 'TS2322']);
  assert.match(r.findings[1].message, /Property 'a' is missing/);
  assert.equal(r.findings[2].file, '');
  assert.equal(r.errors, 3);
});

test('mypy: errors with and without columns, notes folded in, summary lines ignored', () => {
  const out = 'src/pkg/types.py:2:12: error: Incompatible return value type (got "int", expected "str")  [return-value]\n'
    + 'src/pkg/types.py:5: error: Incompatible types in assignment  [assignment]\n'
    + 'src/pkg/types.py:5: note: See https://mypy.rtfd.io/en/stable/x.html\n'
    + 'Found 2 errors in 1 file (checked 4 source files)\n';
  const r = parseOutput('mypy', out);
  assert.equal(r.total, 2);
  assert.deepEqual([r.findings[0].line, r.findings[0].col, r.findings[0].rule], [2, 12, 'return-value']);
  assert.equal(r.findings[1].col, null);
  assert.match(r.findings[1].message, /\(See https/);
  // mypy's own failure (exit 2) gives no findings: the action calls it a crash.
  assert.equal(parseOutput('mypy', 'nonexist_dir: error: Cannot read file: No such file or directory\n').total, 0);
});

test('pyright: --outputjson, 1-based lines, absolute paths made relative', () => {
  const out = JSON.stringify({
    version: '1.1.414',
    generalDiagnostics: [
      { file: '/w/app/src/pkg/types.py', severity: 'error', message: 'Type "int" is not assignable to return type "str"\n  "int" is not assignable to "str"', range: { start: { line: 1, character: 11 } }, rule: 'reportReturnType' },
      { file: '/w/app/src/pkg/x.py', severity: 'information', message: 'info only', range: { start: { line: 0, character: 0 } } },
      { file: '/w/app/src/pkg/y.py', severity: 'warning', message: 'w', range: { start: { line: 3, character: 0 } } },
    ],
    summary: { errorCount: 1, warningCount: 1 },
  });
  const r = parseOutput('pyright', out, 'app', '/w/app');
  assert.equal(r.total, 2);
  assert.equal(r.errors, 1);
  assert.deepEqual([r.findings[0].file, r.findings[0].line, r.findings[0].col], ['app/src/pkg/types.py', 2, 12]);
  assert.doesNotMatch(r.findings[0].message, /\n/);
  assert.throws(() => parseOutput('pyright', 'not json'), /not JSON/);
  assert.throws(() => parseOutput('pyright', '{}'), /no generalDiagnostics/);
});

test('unknown parser is an error', () => {
  assert.throws(() => parseOutput('black', ''), /unknown parser 'black'/);
});

test('table and annotations escape what they print', () => {
  const r = parseOutput('tsc', "src/a|b.ts(1,1): error TS1: bad <tag>, 50% : x\n");
  assert.match(formatTable(r), /\| `src\/a\\\|b\.ts` \| 1 \| bad &lt;tag>/);
  const [a] = formatAnnotations(r, 5, 'Type check');
  assert.equal(a, '::error title=Type check,file=src/a|b.ts,line=1,col=1::bad <tag>, 50%25 : x (TS1)');
  assert.equal(formatTable({ findings: [] }), '');
  const many = { findings: Array.from({ length: 40 }, (_, i) => ({ file: `f${i}`, line: 1, message: 'm', rule: '' })) };
  assert.match(formatTable(many, 10), /…and 30 more/);
  assert.equal(formatAnnotations(many, 15).length, 15);
});

test('buildSummary caps findings and keeps the total', () => {
  const many = { total: 80, findings: Array.from({ length: 80 }, (_, i) => ({ file: `f${i}` })) };
  const s = buildSummary('format', false, '80 files need formatting', many);
  assert.equal(s.total, 80);
  assert.equal(s.findings.length, 50);
  assert.deepEqual(buildSummary('build', true, 'ok'), { check: 'build', passed: true, text: 'ok', total: 0, findings: [] });
});

test('tail keeps the end of a long log, cut at a line start', () => {
  assert.equal(tail('short\n'), 'short');
  const log = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n');
  const t = tail(log, 200);
  assert.ok(t.startsWith('…\nline '));
  assert.ok(t.endsWith('line 499'));
  assert.ok(Buffer.byteLength(t) <= 205);
  assert.equal(buildSummary('build', false, 'failed', null, log).detail.endsWith('line 499'), true);
});

test('CLI: parse, table, summary round trip; bad usage exits 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-'));
  const script = fileURLToPath(new URL('../scripts/tool-findings.mjs', import.meta.url));
  writeFileSync(join(dir, 'raw'), 'Changed lib/a.dart\n');
  let r = spawnSync('node', [script, 'parse', 'dart-format', join(dir, 'raw'), join(dir, 'p.json'), 'app'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  r = spawnSync('node', [script, 'table', join(dir, 'p.json')], { encoding: 'utf8' });
  assert.match(r.stdout, /`app\/lib\/a\.dart`/);
  r = spawnSync('node', [script, 'summary', join(dir, 's.json'), 'format', 'false', '1 file needs formatting', join(dir, 'p.json')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).total, 1);
  writeFileSync(join(dir, 'log'), 'npm ERR! build failed\n');
  r = spawnSync('node', [script, 'summary', join(dir, 's.json'), 'build', 'false', 'npm run build failed', '-', join(dir, 'log')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).detail, 'npm ERR! build failed');
  assert.equal(spawnSync('node', [script, 'summary', join(dir, 's.json'), 'format', 'maybe', 'x']).status, 1);
  assert.equal(spawnSync('node', [script, 'parse', 'nope', join(dir, 'raw'), join(dir, 'p.json')]).status, 1);
  assert.equal(spawnSync('node', [script]).status, 1);
});

if (failures === 0) {
  console.log('All tests passed.');
  process.exit(0);
} else {
  console.log(`${failures} test(s) failed.`);
  process.exit(1);
}
