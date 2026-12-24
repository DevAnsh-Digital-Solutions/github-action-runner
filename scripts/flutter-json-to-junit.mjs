#!/usr/bin/env node
// scripts/flutter-json-to-junit.mjs
//
// Turns the event stream `flutter test --file-reporter json:<file>` writes
// into JUnit XML, so a Flutter test run goes through the same JUnit path as
// pytest (scripts/summarize-junit.mjs for the summary table and annotations,
// and CI Result / the AI review via scripts/check-results.mjs). Used by
// .github/actions/unit-test/action.yml, and unit-tested directly in
// tests/test_flutter-json-to-junit.mjs.
//
// Usage:
//   node flutter-json-to-junit.mjs <flutter-json-file> <base-dir>
// prints the JUnit XML to stdout.
//
// The input is one JSON event per line (the package:test JSON reporter
// protocol). What counts as a test case:
//   - every testDone event that is not hidden;
//   - a hidden one (the "loading <file>" pseudo-test) only when it did not
//     succeed: that is how a test file that fails to compile is reported,
//     and it must show up as an error, not vanish.
// result "failure" -> <failure>, "error" -> <error>, skipped -> <skipped>.
// The messages of the test's error events become the element text. Each
// suite's absolute path is made relative to <base-dir>.
//
// Exits 0 once the input is parsed. Exits 1 (message on stderr) if the file
// can't be read or holds no reporter "start" event (not a flutter test JSON
// report).

import { readFileSync } from 'node:fs';
import { relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

// escapeXml(text) -> text safe inside an XML attribute or element. Control
// characters other than tab/newline/CR are dropped: XML 1.0 forbids them.
export function escapeXml(text) {
  return String(text)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// parseFlutterJson(text, baseDir) -> {suites: [{path, cases: [{name, status, message, time}]}]}
// status: passed | failed | error | skipped.
export function parseFlutterJson(text, baseDir = '') {
  const suites = new Map(); // suite id -> {path, cases}
  const tests = new Map(); // test id -> {name, suiteID, start}
  const errors = new Map(); // test id -> [messages]
  let started = false;
  // The loading pseudo-test's name and a compile error's message hold the
  // runner's absolute path; strip the project folder so they read like the
  // suite paths (test/foo_test.dart).
  const prefix = baseDir ? `${baseDir.replace(/[\\/]+$/, '')}/` : '';
  const strip = (text) => (prefix ? String(text).split(prefix).join('') : String(text));

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue; // a truncated last line (killed run) must not lose the rest
    }
    switch (ev.type) {
      case 'start':
        started = true;
        break;
      case 'suite': {
        const p = ev.suite?.path ?? '';
        const rel = baseDir && isAbsolute(p) ? relative(baseDir, p) : p;
        suites.set(ev.suite.id, { path: rel.split('\\').join('/'), cases: [] });
        break;
      }
      case 'testStart':
        tests.set(ev.test.id, { name: strip(ev.test.name), suiteID: ev.test.suiteID, start: ev.time ?? 0 });
        break;
      case 'error': {
        const list = errors.get(ev.testID) ?? [];
        list.push(strip([ev.error, ev.stackTrace].filter(Boolean).join('\n').trim()));
        errors.set(ev.testID, list);
        break;
      }
      case 'testDone': {
        const t = tests.get(ev.testID);
        if (!t) break;
        if (ev.hidden && ev.result === 'success') break;
        let status = 'passed';
        if (ev.skipped) status = 'skipped';
        else if (ev.result === 'failure') status = 'failed';
        else if (ev.result === 'error') status = 'error';
        const suite = suites.get(t.suiteID) ?? { path: '', cases: [] };
        if (!suites.has(t.suiteID)) suites.set(t.suiteID, suite);
        suite.cases.push({
          name: t.name,
          status,
          message: (errors.get(ev.testID) ?? []).join('\n\n'),
          time: Math.max(((ev.time ?? 0) - t.start) / 1000, 0),
        });
        break;
      }
      default:
        break;
    }
  }
  if (!started) throw new Error('no "start" event found — this does not look like a flutter test JSON report');
  return { suites: [...suites.values()] };
}

// firstLine(text) -> the first non-empty line, for the failure's message
// attribute. A line that only introduces the next one ("Failed to load
// "test/x_test.dart":" before the compiler error) is joined with it, so the
// summary table shows the actual error.
export function firstLine(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1 && lines[0].endsWith(':')) return `${lines[0]} ${lines[1]}`;
  return lines[0] ?? '';
}

// toJunit(parsed) -> JUnit XML text with one <testsuite> per test file.
export function toJunit({ suites }) {
  const out = ['<?xml version="1.0" encoding="utf-8"?>', '<testsuites name="flutter test">'];
  for (const s of suites) {
    const count = (st) => s.cases.filter((c) => c.status === st).length;
    out.push(`<testsuite name="${escapeXml(s.path)}" tests="${s.cases.length}" failures="${count('failed')}" errors="${count('error')}" skipped="${count('skipped')}">`);
    for (const c of s.cases) {
      const open = `<testcase classname="${escapeXml(s.path)}" name="${escapeXml(c.name)}" time="${c.time.toFixed(3)}"`;
      if (c.status === 'passed') {
        out.push(`${open} />`);
      } else if (c.status === 'skipped') {
        out.push(`${open}><skipped /></testcase>`);
      } else {
        const tag = c.status === 'failed' ? 'failure' : 'error';
        out.push(`${open}><${tag} message="${escapeXml(firstLine(c.message))}">${escapeXml(c.message)}</${tag}></testcase>`);
      }
    }
    out.push('</testsuite>');
  }
  out.push('</testsuites>');
  return `${out.join('\n')}\n`;
}

function main(argv) {
  const [inputFile, baseDir] = argv;
  if (!inputFile || !baseDir) {
    console.error('usage: flutter-json-to-junit.mjs <flutter-json-file> <base-dir>');
    return 1;
  }
  try {
    process.stdout.write(toJunit(parseFlutterJson(readFileSync(inputFile, 'utf8'), baseDir)));
  } catch (e) {
    console.error(`could not convert ${inputFile}: ${e.message}`);
    return 1;
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv.slice(2)));
}
