#!/usr/bin/env node
// tests/test_nunit-to-junit.mjs
//
// Unit tests for scripts/nunit-to-junit.mjs. Run directly:
//   node tests/test_nunit-to-junit.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  escapeXml, firstLine, modeOf, parseNunit, statusOf, stripPaths, textContent, toJunit,
} from '../scripts/nunit-to-junit.mjs';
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

const BASE = '/home/runner/work/game/game';

// Shaped like the NUnit 3 file the Unity Test Framework writes with
// -testResults: test-run > project suite > assembly > namespace > fixture >
// test-case. One pass, one assertion failure, one exception (label Error), one
// ignored test, and a parameterized case.
const EDITMODE = `<?xml version="1.0" encoding="utf-8"?>
<test-run id="2" testcasecount="5" result="Failed(Child)" total="5" passed="2" failed="2" inconclusive="0" skipped="1" asserts="0" engine-version="3.5.0.0" clr-version="4.0.30319.42000" start-time="2026-12-23 10:00:00Z" end-time="2026-12-23 10:00:01Z" duration="0.52">
  <test-suite type="TestSuite" id="1000" name="game" fullname="game" runstate="Runnable" testcasecount="5" result="Failed" site="Child" total="5" passed="2" failed="2" inconclusive="0" skipped="1" asserts="0">
    <properties><property name="platform" value="EditMode" /></properties>
    <test-suite type="Assembly" id="1004" name="Tests.dll" fullname="/github/workspace/Library/ScriptAssemblies/Tests.dll" runstate="Runnable" testcasecount="5" result="Failed" site="Child">
      <test-suite type="TestSuite" id="1005" name="Tests" fullname="Tests" runstate="Runnable" testcasecount="5" result="Failed" site="Child">
        <test-suite type="TestFixture" id="1001" name="CalculatorTests" fullname="Tests.CalculatorTests" classname="Tests.CalculatorTests" runstate="Runnable" testcasecount="5" result="Failed" site="Child">
          <test-case id="1002" name="Add_ReturnsSum" fullname="Tests.CalculatorTests.Add_ReturnsSum" methodname="Add_ReturnsSum" classname="Tests.CalculatorTests" runstate="Runnable" seed="1" result="Passed" start-time="2026-12-23 10:00:00Z" end-time="2026-12-23 10:00:00Z" duration="0.012" asserts="0">
            <properties />
          </test-case>
          <test-case id="1003" name="Subtract_ReturnsDifference" fullname="Tests.CalculatorTests.Subtract_ReturnsDifference" methodname="Subtract_ReturnsDifference" classname="Tests.CalculatorTests" runstate="Runnable" seed="2" result="Failed" duration="0.031" asserts="0">
            <properties />
            <failure>
              <message><![CDATA[  Expected: 1
  But was:  5
]]></message>
              <stack-trace><![CDATA[at Tests.CalculatorTests.Subtract_ReturnsDifference () [0x00001] in /github/workspace/Assets/Tests/CalculatorTests.cs:15
]]></stack-trace>
            </failure>
          </test-case>
          <test-case id="1006" name="Divide_ByZero" fullname="Tests.CalculatorTests.Divide_ByZero" methodname="Divide_ByZero" classname="Tests.CalculatorTests" runstate="Runnable" seed="3" result="Failed" label="Error" duration="0.004" asserts="0">
            <failure>
              <message><![CDATA[System.DivideByZeroException : Attempted to divide by zero & failed]]></message>
              <stack-trace><![CDATA[at Calculator.Divide (System.Int32 a, System.Int32 b) [0x00001] in ${BASE}/Assets/Scripts/Calculator.cs:9
]]></stack-trace>
            </failure>
          </test-case>
          <test-case id="1007" name="Later" fullname="Tests.CalculatorTests.Later" classname="Tests.CalculatorTests" runstate="Ignored" result="Skipped" label="Ignored" duration="0" asserts="0">
            <properties><property name="_SKIPREASON" value="not done" /></properties>
            <reason><message><![CDATA[not done]]></message></reason>
          </test-case>
          <test-case id="1008" name="Multiply(2,3,6)" fullname="Tests.CalculatorTests.Multiply(2,3,6)" classname="Tests.CalculatorTests" result="Passed" duration="0.001" asserts="0" />
        </test-suite>
      </test-suite>
    </test-suite>
  </test-suite>
</test-run>
`;

const PLAYMODE = `<?xml version="1.0" encoding="utf-8"?>
<test-run id="2" testcasecount="1" result="Passed" total="1" passed="1" failed="0" inconclusive="0" skipped="0">
  <test-suite type="TestFixture" name="PlayerTests" fullname="PlayTests.PlayerTests" classname="PlayTests.PlayerTests" result="Passed">
    <test-case id="1" name="Jumps" fullname="PlayTests.PlayerTests.Jumps" classname="PlayTests.PlayerTests" result="Passed" duration="1.5" />
  </test-suite>
</test-run>
`;

test('statusOf maps NUnit results and labels', () => {
  assert.equal(statusOf('Passed', ''), 'passed');
  assert.equal(statusOf('Failed', ''), 'failed');
  assert.equal(statusOf('Failed', 'Error'), 'error');
  assert.equal(statusOf('Failed', 'Cancelled'), 'error');
  assert.equal(statusOf('Skipped', 'Ignored'), 'skipped');
  assert.equal(statusOf('Inconclusive', ''), 'skipped');
});

test('textContent reads CDATA as-is and decodes entities elsewhere', () => {
  assert.equal(textContent('<![CDATA[a < b]]>'), 'a < b');
  assert.equal(textContent('x &amp; y'), 'x & y');
  // NUnit splits a literal "]]>" across two CDATA sections.
  assert.equal(textContent('<![CDATA[a]]]]><![CDATA[>b]]>'), 'a]]>b');
});

test('parseNunit reads every test-case with status, suite and time', () => {
  const run = parseNunit(EDITMODE, 'editmode', BASE);
  assert.equal(run.cases.length, 5);
  assert.deepEqual(run.cases.map((c) => c.status), ['passed', 'failed', 'error', 'skipped', 'passed']);
  assert.ok(run.cases.every((c) => c.suite === 'Tests.CalculatorTests'));
  assert.equal(run.cases[1].time, 0.031);
  assert.equal(run.cases[4].name, 'Multiply(2,3,6)');
  assert.equal(run.cases[3].message, 'not done');
});

test('parseNunit strips container and checkout paths from messages and stacks', () => {
  const run = parseNunit(EDITMODE, 'editmode', BASE);
  assert.match(run.cases[1].detail, /in Assets\/Tests\/CalculatorTests\.cs:15/);
  assert.match(run.cases[2].detail, /in Assets\/Scripts\/Calculator\.cs:9/);
  assert.ok(!run.cases.some((c) => c.detail.includes('/github/workspace') || c.detail.includes(BASE)));
  assert.equal(stripPaths(`${BASE}/a.cs and /github/workspace/b.cs`, `${BASE}/`), 'a.cs and b.cs');
});

test('parseNunit rejects a file that is not an NUnit 3 result', () => {
  assert.throws(() => parseNunit('<testsuites></testsuites>', 'editmode', BASE), /no <test-run> element/);
});

test('parseNunit returns no cases for a run with no tests', () => {
  const run = parseNunit('<test-run id="2" testcasecount="0" result="Passed" total="0"></test-run>', 'editmode', BASE);
  assert.equal(run.cases.length, 0);
});

test('modeOf reads the test mode from game-ci file names', () => {
  assert.equal(modeOf('/x/artifacts/editmode-results.xml'), 'editmode');
  assert.equal(modeOf('playmode-results.xml'), 'playmode');
  assert.equal(modeOf('custom.xml'), 'custom');
});

test('firstLine joins NUnit "Expected:" with its "But was:" line', () => {
  assert.equal(firstLine('  Expected: 1\n  But was:  5\n'), 'Expected: 1 But was:  5');
  assert.equal(firstLine('System.Exception : boom\nmore'), 'System.Exception : boom');
  assert.equal(firstLine(''), '');
});

test('toJunit output is read by summarize-junit with the right totals', () => {
  const xml = toJunit([parseNunit(EDITMODE, 'editmode', BASE), parseNunit(PLAYMODE, 'playmode', BASE)]);
  const r = parseJunit(xml);
  assert.equal(r.total, 6);
  assert.equal(r.passed, 3);
  assert.equal(r.failed, 2);
  assert.equal(r.skipped, 1);
  const names = r.failures.map((f) => f.name).join(' | ');
  assert.match(names, /Subtract_ReturnsDifference/);
  assert.match(names, /Divide_ByZero/);
  assert.match(xml, /<testsuite name="editmode: Tests\.CalculatorTests" tests="5" failures="1" errors="1" skipped="1">/);
  assert.match(xml, /<testsuite name="playmode: PlayTests\.PlayerTests" tests="1" failures="0" errors="0" skipped="0">/);
  assert.match(xml, /Attempted to divide by zero &amp; failed/);
});

test('escapeXml escapes markup and drops forbidden control characters', () => {
  assert.equal(escapeXml('<a b="c">&\u0001'), '&lt;a b=&quot;c&quot;&gt;&amp;');
});

test('CLI converts several files to stdout and fails clearly on a bad file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nunit-'));
  writeFileSync(join(dir, 'editmode-results.xml'), EDITMODE);
  writeFileSync(join(dir, 'playmode-results.xml'), PLAYMODE);
  writeFileSync(join(dir, 'bad-results.xml'), '<nope/>');
  const script = fileURLToPath(new URL('../scripts/nunit-to-junit.mjs', import.meta.url));
  const xml = execFileSync('node', [script, BASE, join(dir, 'editmode-results.xml'), join(dir, 'playmode-results.xml')], { encoding: 'utf8' });
  assert.match(xml, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<testsuites name="unity test">/);
  assert.equal((xml.match(/<testcase /g) ?? []).length, 6);
  assert.throws(() => execFileSync('node', [script, BASE, join(dir, 'bad-results.xml')], { stdio: 'pipe' }));
  assert.throws(() => execFileSync('node', [script, BASE], { stdio: 'pipe' }));
});

if (failures === 0) {
  console.log('All tests passed.');
  process.exit(0);
} else {
  console.log(`${failures} test(s) failed.`);
  process.exit(1);
}
