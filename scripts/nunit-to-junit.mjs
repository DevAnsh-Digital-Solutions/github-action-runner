#!/usr/bin/env node
// scripts/nunit-to-junit.mjs
//
// Turns the NUnit 3 result files the Unity Test Framework writes (one per
// test mode, e.g. editmode-results.xml and playmode-results.xml, written by
// game-ci/unity-test-runner) into one JUnit XML file, so a Unity test run
// gets the same summary table, PR annotations, CI Result row and AI review
// input as pytest's and flutter's (scripts/summarize-junit.mjs reads it).
// Used by .github/actions/unit-test/action.yml, and unit-tested in
// tests/test_nunit-to-junit.mjs.
//
// Usage:
//   node nunit-to-junit.mjs <base-dir> <nunit-xml-file> [<nunit-xml-file> ...]
//
// Writes the JUnit XML to stdout: one <testsuite> per test mode and fixture
// ("editmode: Tests.CalculatorTests"), one <testcase> per NUnit test-case.
// NUnit results map as: Passed -> pass; Failed -> <failure>, or <error> when
// NUnit labels it Error (an exception rather than a failed assertion) or
// Cancelled; Skipped, Ignored and Inconclusive -> <skipped> (NUnit itself
// does not count those as failures). File paths in messages and stack traces
// are made relative: the editor runs in Docker with the repo mounted at
// /github/workspace, and <base-dir> (the runner's checkout path) is stripped
// too.
//
// Reads the XML with regular expressions rather than an XML parser: this repo
// deliberately has no dependency tree, and NUnit's test-case elements never
// nest, so the subset needed here is small and regular.
//
// Exits 0 once every file is converted (a run with failing tests is still a
// successful conversion). Exits 1 (message on stderr) if a file can't be read
// or has no <test-run> element (not an NUnit 3 result file).

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

// The editor container's mount point for GITHUB_WORKSPACE (game-ci's docker
// run mounts the workspace there), so stack traces name files under it.
const CONTAINER_WORKSPACE = '/github/workspace/';

// escapeXml(text) -> text safe inside an XML attribute or element. Control
// characters XML 1.0 forbids are dropped (a test's output can contain them).
export function escapeXml(text) {
  return String(text)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// unescapeXml(text) -> text with the predefined entities and numeric
// character references decoded.
export function unescapeXml(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&'); // last, so "&amp;lt;" decodes to "&lt;" and not "<"
}

// textContent(xml) -> the text of an element's content: CDATA sections taken
// as-is (NUnit splits a "]]>" in the text across two sections), everything
// else entity-decoded.
export function textContent(xml) {
  let out = '';
  let rest = xml;
  for (;;) {
    const i = rest.indexOf('<![CDATA[');
    if (i === -1) break;
    out += unescapeXml(rest.slice(0, i));
    const end = rest.indexOf(']]>', i + 9);
    if (end === -1) {
      out += rest.slice(i + 9);
      rest = '';
      break;
    }
    out += rest.slice(i + 9, end);
    rest = rest.slice(end + 3);
  }
  return out + unescapeXml(rest);
}

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:.-]+)="([^"]*)"/g)) out[m[1]] = unescapeXml(m[2]);
  return out;
}

// child(xml, path) -> the content of the first <a><b>...</b></a> found along
// the element names in `path`, or '' when absent.
function child(xml, ...path) {
  let cur = xml;
  for (const name of path) {
    const m = cur.match(new RegExp(`<${name}\\b[^>]*?(?:/>|>([\\s\\S]*?)</${name}>)`));
    if (!m) return '';
    cur = m[1] ?? '';
  }
  return cur;
}

// stripPaths(text, baseDir) -> text with the container and runner checkout
// path prefixes removed, so messages name files the way the repo does.
export function stripPaths(text, baseDir) {
  let out = text.split(CONTAINER_WORKSPACE).join('');
  if (baseDir) {
    const prefix = baseDir.endsWith('/') ? baseDir : `${baseDir}/`;
    out = out.split(prefix).join('');
  }
  return out;
}

// statusOf(result, label) -> passed | failed | error | skipped.
export function statusOf(result, label) {
  if (result === 'Passed') return 'passed';
  if (result === 'Failed') return label === 'Error' || label === 'Cancelled' ? 'error' : 'failed';
  return 'skipped'; // Skipped (incl. label Ignored/Explicit), Inconclusive, Warning
}

// parseNunit(xmlText, mode, baseDir) -> {mode, cases:[{suite, name, status,
// time, message, detail}]}. Throws when there is no <test-run> root.
export function parseNunit(xmlText, mode, baseDir) {
  if (!/<test-run\b/.test(xmlText)) {
    throw new Error('no <test-run> element found — this does not look like an NUnit 3 result file');
  }
  const cases = [];
  const re = /<test-case\b([^>]*?)(?:\/>|>([\s\S]*?)<\/test-case>)/g;
  for (const m of xmlText.matchAll(re)) {
    const a = attrs(m[1]);
    const body = m[2] ?? '';
    const status = statusOf(a.result ?? '', a.label ?? '');
    const fullname = a.fullname ?? a.name ?? '';
    // classname is the fixture; older writers leave it out, so fall back to
    // the fullname without its last segment.
    const suite = a.classname || fullname.replace(/\.[^.]*$/, '') || '(no fixture)';
    let message = '';
    let detail = '';
    if (status === 'failed' || status === 'error') {
      message = stripPaths(textContent(child(body, 'failure', 'message')).trim(), baseDir);
      const stack = stripPaths(textContent(child(body, 'failure', 'stack-trace')).trim(), baseDir);
      if (!message) message = `test ${a.result}${a.label ? ` (${a.label})` : ''} with no message`;
      detail = stack ? `${message}\n${stack}` : message;
    } else if (status === 'skipped') {
      message = textContent(child(body, 'reason', 'message')).trim();
    }
    cases.push({
      suite,
      name: a.name ?? fullname,
      status,
      time: Number.parseFloat(a.duration ?? '0') || 0,
      message,
      detail,
    });
  }
  return { mode, cases };
}

// modeOf(filePath) -> the test mode named by game-ci's file name
// ("playmode-results.xml" -> "playmode"), else the file's base name.
export function modeOf(filePath) {
  return basename(filePath).replace(/-results\.xml$/i, '').replace(/\.xml$/i, '');
}

// firstLine(text) -> the first non-empty line, for the failure's message
// attribute (NUnit indents "Expected: ..." / "But was: ..." on two lines, so
// a line ending in ":" or a lone "Expected:" line is joined with the next).
export function firstLine(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1 && (lines[0].endsWith(':') || /^Expected:/.test(lines[0]))) {
    return `${lines[0]} ${lines[1]}`;
  }
  return lines[0] ?? '';
}

// toJunit(runs) -> JUnit XML text, one <testsuite> per mode + fixture.
export function toJunit(runs) {
  const out = ['<?xml version="1.0" encoding="utf-8"?>', '<testsuites name="unity test">'];
  for (const run of runs) {
    const suites = new Map();
    for (const c of run.cases) {
      if (!suites.has(c.suite)) suites.set(c.suite, []);
      suites.get(c.suite).push(c);
    }
    for (const [suite, cases] of suites) {
      const name = `${run.mode}: ${suite}`;
      const count = (st) => cases.filter((c) => c.status === st).length;
      out.push(`<testsuite name="${escapeXml(name)}" tests="${cases.length}" failures="${count('failed')}" errors="${count('error')}" skipped="${count('skipped')}">`);
      for (const c of cases) {
        const open = `<testcase classname="${escapeXml(name)}" name="${escapeXml(c.name)}" time="${c.time.toFixed(3)}"`;
        if (c.status === 'passed') {
          out.push(`${open} />`);
        } else if (c.status === 'skipped') {
          out.push(c.message ? `${open}><skipped message="${escapeXml(firstLine(c.message))}" /></testcase>` : `${open}><skipped /></testcase>`);
        } else {
          const tag = c.status === 'failed' ? 'failure' : 'error';
          out.push(`${open}><${tag} message="${escapeXml(firstLine(c.message))}">${escapeXml(c.detail)}</${tag}></testcase>`);
        }
      }
      out.push('</testsuite>');
    }
  }
  out.push('</testsuites>');
  return `${out.join('\n')}\n`;
}

function main(argv) {
  const [baseDir, ...files] = argv;
  if (!baseDir || files.length === 0) {
    console.error('usage: nunit-to-junit.mjs <base-dir> <nunit-xml-file> [<nunit-xml-file> ...]');
    return 1;
  }
  const runs = [];
  for (const file of files) {
    try {
      runs.push(parseNunit(readFileSync(file, 'utf8'), modeOf(file), baseDir));
    } catch (e) {
      console.error(`could not convert ${file}: ${e.message}`);
      return 1;
    }
  }
  process.stdout.write(toJunit(runs));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv.slice(2)));
}
