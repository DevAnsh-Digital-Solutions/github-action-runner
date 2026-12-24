#!/usr/bin/env node
// scripts/dart-analyze-to-sarif.mjs
//
// Turns `dart analyze --format=machine` output into a SARIF 2.1.0 file, so a
// Flutter project's lint findings go through the same SARIF path as ESLint
// and ruff (code-scanning upload, findings table, capped PR annotations, CI
// Result and the AI review). The Dart analyzer has no SARIF output of its
// own. Used by .github/actions/lint/action.yml, and unit-tested directly in
// tests/test_dart-analyze-to-sarif.mjs.
//
// Usage:
//   node dart-analyze-to-sarif.mjs <machine-output-file> <base-dir> <out.sarif>
//
// The machine format is one finding per line:
//   SEVERITY|TYPE|CODE|FILE|LINE|COLUMN|LENGTH|MESSAGE
// with `|` and `\` inside a field escaped as `\|` and `\\`. Lines that are
// not in that shape (progress text, blank lines) are ignored. SEVERITY maps
// to a SARIF level: ERROR -> error, WARNING -> warning, INFO -> note. FILE is
// absolute; it is made relative to <base-dir> (the analyzed project) so
// annotations and code scanning point at repo files.
//
// Prints {"error": n, "warning": n, "note": n, "total": n} to stdout: the
// lint action decides pass/fail from these counts and its fail_on input.
//
// Exits 0 once the SARIF file is written, whatever the findings. Exits 1
// (message on stderr) if the input can't be read or the output can't be
// written.

import { readFileSync, writeFileSync } from 'node:fs';
import { relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const LEVELS = { ERROR: 'error', WARNING: 'warning', INFO: 'note' };

// splitMachineLine(line) -> fields, splitting on unescaped `|` and undoing
// the `\|` / `\\` escapes.
export function splitMachineLine(line) {
  const fields = [];
  let current = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      current += line[i + 1];
      i += 1;
    } else if (ch === '|') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

// parseMachineOutput(text, baseDir) -> [{level, ruleId, file, line, column, message}]
export function parseMachineOutput(text, baseDir = '') {
  const findings = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const fields = splitMachineLine(line);
    if (fields.length < 8) continue;
    const [severity, , code, file, lineNo, column, , ...rest] = fields;
    const level = LEVELS[severity];
    const lineNum = Number(lineNo);
    if (!level || !code || !file || !Number.isInteger(lineNum)) continue;
    // A message that itself held an unescaped `|` would have been split; glue it back.
    const message = rest.join('|').trim();
    const rel = baseDir && isAbsolute(file) ? relative(baseDir, file) : file;
    findings.push({
      level,
      ruleId: code.toLowerCase(),
      file: rel.split('\\').join('/'),
      line: Math.max(lineNum, 1),
      column: Math.max(Number(column) || 1, 1),
      message,
    });
  }
  return findings;
}

// toSarif(findings) -> a SARIF 2.1.0 log object with one run for the Dart analyzer.
export function toSarif(findings) {
  const ruleIds = [...new Set(findings.map((f) => f.ruleId))].sort();
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'dart analyze',
          informationUri: 'https://dart.dev/tools/dart-analyze',
          rules: ruleIds.map((id) => ({
            id,
            helpUri: `https://dart.dev/tools/diagnostics/${id}`,
          })),
        },
      },
      results: findings.map((f) => ({
        ruleId: f.ruleId,
        level: f.level,
        message: { text: f.message || f.ruleId },
        locations: [{
          physicalLocation: {
            artifactLocation: { uri: f.file },
            region: { startLine: f.line, startColumn: f.column },
          },
        }],
      })),
    }],
  };
}

// countLevels(findings) -> {error, warning, note, total}
export function countLevels(findings) {
  const counts = { error: 0, warning: 0, note: 0, total: findings.length };
  for (const f of findings) counts[f.level] += 1;
  return counts;
}

function main(argv) {
  const [inputFile, baseDir, outFile] = argv;
  if (!inputFile || !baseDir || !outFile) {
    console.error('usage: dart-analyze-to-sarif.mjs <machine-output-file> <base-dir> <out.sarif>');
    return 1;
  }
  let text;
  try {
    text = readFileSync(inputFile, 'utf8');
  } catch (e) {
    console.error(`could not read ${inputFile}: ${e.message}`);
    return 1;
  }
  const findings = parseMachineOutput(text, baseDir);
  try {
    writeFileSync(outFile, `${JSON.stringify(toSarif(findings), null, 2)}\n`);
  } catch (e) {
    console.error(`could not write ${outFile}: ${e.message}`);
    return 1;
  }
  console.log(JSON.stringify(countLevels(findings)));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv.slice(2)));
}
