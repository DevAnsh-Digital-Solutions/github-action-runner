#!/usr/bin/env node
// scripts/tool-findings.mjs
//
// Reads the plain-text output of the format and type checkers (tools with no
// SARIF output) into one findings format, and renders it for the job summary,
// PR annotations and the check-summary.json file that CI Result and the AI
// review read. Used by .github/actions/format/ and .github/actions/type-check/,
// and unit-tested in tests/test_tool-findings.mjs.
//
// Usage:
//   node tool-findings.mjs parse <parser> <raw-output-file> <out.json> [path-prefix] [cwd]
//   node tool-findings.mjs table <findings.json> [maxRows]
//   node tool-findings.mjs annotations <findings.json> <maxAnnotations> <title>
//   node tool-findings.mjs summary <out.json> <check> <passed> <text> [findings.json|-] [detail-file]
//
// Parsers: prettier, ruff-format, dart-format, dotnet-format (format check);
// tsc, mypy, pyright (type check; pyright reads its --outputjson). A finding is
// {file, line, col, severity, message, rule}; file paths are made
// repo-root relative by joining [path-prefix] (the check's working_dir), so
// annotations land on the right file; [cwd], the folder the tool ran in, is
// stripped from absolute paths first.
//
// "summary" writes {check, passed, text, total, findings[, detail]}
// (findings capped at 50) for scripts/check-results.mjs. [detail-file] adds
// the last 4 KB of a log (a failed build's output) as `detail`, so the AI
// review can explain the failure.
//
// Exits 0 on success, 1 (message on stderr) on unreadable input or an unknown
// parser.

import { readFileSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_SUMMARY_FINDINGS = 50;
const MAX_DETAIL_BYTES = 4096;

// rel(file, prefix) -> repo-root relative path (posix), "./" and duplicate
// slashes removed. Absolute paths are left as they are.
export function rel(file, prefix = '') {
  const f = String(file).trim().replace(/\\/g, '/');
  if (f.startsWith('/')) return posix.normalize(f);
  const p = prefix && prefix !== '.' ? prefix : '';
  return posix.normalize(p ? `${p}/${f}` : f).replace(/^\.\//, '');
}

const finding = (o) => ({ file: o.file, line: o.line ?? null, col: o.col ?? null, severity: o.severity ?? 'error', message: o.message ?? '', rule: o.rule ?? '' });

// stripAnsi(text) -> text without terminal color codes (some tools add them
// even when not on a terminal).
// eslint-disable-next-line no-control-regex
export const stripAnsi = (t) => t.replace(/\u001b\[[0-9;]*m/g, '');

export const PARSERS = {
  // `prettier --check`: "[warn] src/a.ts" per unformatted file, then a
  // closing "[warn] Code style issues found ..." line that names no file.
  prettier(text) {
    const out = [];
    for (const line of stripAnsi(text).split('\n')) {
      const m = line.match(/^\[warn\]\s+(.+?)\s*$/);
      if (m && !/^Code style issues/.test(m[1]) && !/^Checking formatting/.test(m[1])) {
        out.push(finding({ file: m[1], message: 'not formatted with Prettier', rule: 'prettier' }));
      }
    }
    return out;
  },
  // `ruff format --check`, whose output changed across ruff versions (the
  // project pins its own ruff, so all are read):
  //   older:   "Would reformat: src/a.py"
  //   concise: "src/a.py:2:13: unformatted: File would be reformatted"
  //   full (0.15+ default): "unformatted: File would be reformatted" then
  //            " --> src/a.py:2:13"
  // One finding per file.
  'ruff-format'(text) {
    const out = [];
    const seen = new Set();
    const add = (file, line, col) => {
      if (seen.has(file)) return;
      seen.add(file);
      out.push(finding({ file, line, col, message: 'not formatted with ruff format', rule: 'ruff-format' }));
    };
    let pending = false;
    for (const line of stripAnsi(text).split('\n')) {
      let m = line.match(/^Would reformat:\s+(.+?)\s*$/);
      if (m) { add(m[1], null, null); continue; }
      m = line.match(/^(.+?):(\d+):(\d+):\s+unformatted:/);
      if (m) { add(m[1], Number(m[2]), Number(m[3])); continue; }
      if (/^unformatted:/.test(line)) { pending = true; continue; }
      m = line.match(/^\s*-->\s+(.+?):(\d+):(\d+)\s*$/);
      if (m && pending) { add(m[1], Number(m[2]), Number(m[3])); pending = false; continue; }
      if (/^\S/.test(line)) pending = false; // another diagnostic's header
    }
    return out;
  },
  // `dart format --output=none --set-exit-if-changed`: "Changed lib/a.dart".
  'dart-format'(text) {
    const out = [];
    for (const line of stripAnsi(text).split('\n')) {
      const m = line.match(/^Changed\s+(.+?)\s*$/);
      if (m) out.push(finding({ file: m[1], message: 'not formatted with dart format', rule: 'dart-format' }));
    }
    return out;
  },
  // `dotnet format whitespace --verify-no-changes`: one diagnostic per spot,
  // "path/File.cs(3,1): error WHITESPACE: Fix whitespace formatting. ... [proj]".
  // Several per file: kept, each with its line.
  'dotnet-format'(text) {
    const out = [];
    for (const line of stripAnsi(text).split('\n')) {
      const m = line.match(/^\s*(.+?\.cs)\((\d+),(\d+)\):\s+(error|warning)\s+([A-Z0-9_]+):\s+(.*?)(?:\s+\[[^\]]*\])?\s*$/);
      if (m) out.push(finding({ file: m[1], line: Number(m[2]), col: Number(m[3]), severity: m[4], message: m[6], rule: m[5] }));
    }
    return out;
  },
  // `tsc --noEmit --pretty false`: "src/a.ts(3,7): error TS2322: message".
  // A message can continue on indented lines; they are appended.
  tsc(text) {
    const out = [];
    for (const line of stripAnsi(text).split('\n')) {
      const m = line.match(/^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.*)$/);
      if (m) {
        out.push(finding({ file: m[1], line: Number(m[2]), col: Number(m[3]), severity: m[4], message: m[6].trim(), rule: m[5] }));
      } else if (/^\s+\S/.test(line) && out.length > 0) {
        out[out.length - 1].message += ` ${line.trim()}`;
      } else {
        // A diagnostic with no file (bad tsconfig, missing --project): file ''.
        const g = line.match(/^(error|warning)\s+(TS\d+):\s+(.*)$/);
        if (g) out.push(finding({ file: '', severity: g[1], message: g[3].trim(), rule: g[2] }));
      }
    }
    return out;
  },
  // mypy: "src/a.py:3: error: message  [code]" (":col" with
  // --show-column-numbers). "note:" lines add to the previous error.
  mypy(text) {
    const out = [];
    for (const line of stripAnsi(text).split('\n')) {
      const m = line.match(/^(.+?\.pyi?):(\d+)(?::(\d+))?:\s+(error|note|warning):\s+(.*?)(?:\s+\[([\w-]+)\])?\s*$/);
      if (!m) continue;
      if (m[4] === 'note') {
        if (out.length > 0 && out[out.length - 1].file === m[1]) out[out.length - 1].message += ` (${m[5]})`;
        continue;
      }
      out.push(finding({ file: m[1], line: Number(m[2]), col: m[3] ? Number(m[3]) : null, severity: m[4], message: m[5], rule: m[6] ?? '' }));
    }
    return out;
  },
  // `pyright --outputjson`: generalDiagnostics[]. Lines are 0-based there.
  pyright(text) {
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      throw new Error(`pyright output is not JSON (${e.message}); run it with --outputjson`);
    }
    if (!Array.isArray(j.generalDiagnostics)) throw new Error('no generalDiagnostics array — this does not look like pyright --outputjson output');
    return j.generalDiagnostics
      .filter((d) => d.severity === 'error' || d.severity === 'warning')
      .map((d) => finding({
        file: d.file ?? '',
        line: d.range?.start?.line != null ? d.range.start.line + 1 : null,
        col: d.range?.start?.character != null ? d.range.start.character + 1 : null,
        severity: d.severity,
        message: String(d.message ?? '').replace(/\s*\n\s*/g, ' '),
        rule: d.rule ?? '',
      }));
  },
};

// parseOutput(parser, text, prefix, cwd) -> {tool, total, errors, findings}
// cwd: the folder the tool ran in; a tool that prints absolute paths
// (pyright) has it stripped first, so every path ends up repo-relative.
export function parseOutput(parser, text, prefix = '', cwd = '') {
  const fn = PARSERS[parser];
  if (!fn) throw new Error(`unknown parser '${parser}'. Known: ${Object.keys(PARSERS).join(', ')}`);
  const base = cwd ? `${cwd.replace(/\/+$/, '')}/` : '';
  const local = (file) => (base && file.startsWith(base) ? file.slice(base.length) : file);
  const findings = fn(text).map((f) => ({ ...f, file: f.file ? rel(local(f.file), prefix) : '' }));
  return { tool: parser, total: findings.length, errors: findings.filter((f) => f.severity === 'error').length, findings };
}

const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/</g, '&lt;');

// formatTable(parsed, maxRows) -> markdown File | Line | Message table.
export function formatTable({ findings }, maxRows = 30) {
  if (findings.length === 0) return '';
  const rows = findings.slice(0, maxRows).map((f) => `| \`${esc(f.file || '(no file)')}\` | ${f.line ?? ''} | ${esc(f.rule ? `${f.message} (${f.rule})` : f.message)} |`);
  const more = findings.length > maxRows ? `\n\n…and ${findings.length - maxRows} more (see the step log).` : '';
  return `| File | Line | Problem |\n|---|---|---|\n${rows.join('\n')}${more}`;
}

// annotationValue(text) / annotationProperty(text) -> text escaped for a
// workflow command, so a message can't end the command early.
const annotationValue = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const annotationProperty = (s) => annotationValue(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

// formatAnnotations(parsed, max, title) -> workflow command lines.
export function formatAnnotations({ findings }, max = 15, title = 'Check') {
  return findings.slice(0, max).map((f) => {
    const level = f.severity === 'warning' ? 'warning' : 'error';
    const props = [`title=${annotationProperty(title)}`];
    if (f.file && !f.file.startsWith('/')) props.push(`file=${annotationProperty(f.file)}`);
    if (f.line) props.push(`line=${f.line}`);
    if (f.col) props.push(`col=${f.col}`);
    return `::${level} ${props.join(',')}::${annotationValue(f.rule ? `${f.message} (${f.rule})` : f.message)}`;
  });
}

// tail(text, maxBytes) -> the end of a log, cut at a line start.
export function tail(text, maxBytes = MAX_DETAIL_BYTES) {
  const t = stripAnsi(String(text)).trimEnd();
  if (Buffer.byteLength(t) <= maxBytes) return t;
  const cut = Buffer.from(t).subarray(-maxBytes).toString('utf8');
  const nl = cut.indexOf('\n');
  return `…${nl === -1 ? cut : cut.slice(nl)}`;
}

// buildSummary(check, passed, text, parsed, detail) -> the check-summary.json object.
export function buildSummary(check, passed, text, parsed = null, detail = '') {
  const findings = parsed?.findings ?? [];
  const out = { check, passed, text, total: parsed?.total ?? 0, findings: findings.slice(0, MAX_SUMMARY_FINDINGS) };
  if (detail) out.detail = tail(detail);
  return out;
}

function main(argv) {
  const [mode, ...args] = argv;
  try {
    if (mode === 'parse') {
      const [parser, raw, out, prefix = '', cwd = ''] = args;
      if (!parser || !raw || !out) throw new Error('usage: parse <parser> <raw-output-file> <out.json> [path-prefix] [cwd]');
      writeFileSync(out, JSON.stringify(parseOutput(parser, readFileSync(raw, 'utf8'), prefix, cwd), null, 2));
    } else if (mode === 'table') {
      const [file, max = '30'] = args;
      console.log(formatTable(JSON.parse(readFileSync(file, 'utf8')), Number(max)));
    } else if (mode === 'annotations') {
      const [file, max = '15', title = 'Check'] = args;
      for (const l of formatAnnotations(JSON.parse(readFileSync(file, 'utf8')), Number(max), title)) console.log(l);
    } else if (mode === 'summary') {
      const [out, check, passed, text, parsedFile, detailFile] = args;
      if (!out || !check || !['true', 'false'].includes(passed) || text === undefined) {
        throw new Error('usage: summary <out.json> <check> <true|false> <text> [findings.json|-] [detail-file]');
      }
      const parsed = parsedFile && parsedFile !== '-' ? JSON.parse(readFileSync(parsedFile, 'utf8')) : null;
      const detail = detailFile ? readFileSync(detailFile, 'utf8') : '';
      writeFileSync(out, JSON.stringify(buildSummary(check, passed === 'true', text, parsed, detail), null, 2));
    } else {
      throw new Error('usage: tool-findings.mjs parse|table|annotations|summary ...');
    }
  } catch (e) {
    console.error(`tool-findings: ${e.message}`);
    return 1;
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv.slice(2)));
}
