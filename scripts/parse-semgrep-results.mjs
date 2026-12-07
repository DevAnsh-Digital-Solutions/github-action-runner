#!/usr/bin/env node
// scripts/parse-semgrep-results.mjs
//
// Reads a `semgrep scan --json-output` results file: counts the findings per
// severity, compares them with the severity that should fail the check, and
// renders the findings table (Severity | Rule | Location | Message, most severe
// first). Used by .github/actions/sast/action.yml and unit-tested directly in
// tests/test_parse-semgrep-results.mjs. Kept out of the action's shell so the
// severity logic is testable and does not depend on jq.
//
// Usage:
//   node parse-semgrep-results.mjs <semgrep-json> <fail-on> <out-dir>
//       Parses the file once and writes, into <out-dir>:
//         summary.md          counts table and findings table, for $GITHUB_STEP_SUMMARY
//         findings.txt        the findings table as aligned plain text, for a step log
//         sast-findings.json  {"total","counts","findings":[{severity,rule,file,line}]},
//                             the file the CI Result job and the AI review read:
//                             no message and no code
//         report.env          scanned=N|unknown, total=N, at_or_above=N (source-able)
//       and prints up to 15 ::error / ::warning / ::notice lines, most severe
//       first, so the findings show on the PR's "Files changed" tab without a
//       Code Security license (the SARIF upload needs one on a private repo).
//   node parse-semgrep-results.mjs strip-snippets <sarif-in> <sarif-out>
//       Copies a SARIF file without the source code Semgrep embeds in it.
// Exits 0 once the file is parsed, whatever the count: the caller decides what
// to do with it. Exits 1 (message on stderr) when the arguments are wrong, or
// the file cannot be read or is not Semgrep JSON.
//
// Severity. Semgrep rules carry one of three levels, ERROR, WARNING and INFO.
// docs/CHECK-POLICY.md says SAST blocks on CRITICAL: that is Semgrep's top
// level, ERROR. Newer rule schemas also allow CRITICAL, HIGH, MEDIUM and LOW,
// which fold into those three (CRITICAL and HIGH into ERROR, MEDIUM into
// WARNING, LOW into INFO). A level this script does not know counts as WARNING:
// it is shown and never blocks, but is not silently dropped.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { escapeData, escapeProperty } from './summarize-sarif.mjs';

export const TIERS = ['ERROR', 'WARNING', 'INFO'];
const RANK = { ERROR: 3, WARNING: 2, INFO: 1 };
const ALIASES = { CRITICAL: 'ERROR', HIGH: 'ERROR', MEDIUM: 'WARNING', LOW: 'INFO' };

// normalizeSeverity(raw) -> 'ERROR' | 'WARNING' | 'INFO'
export function normalizeSeverity(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  if (RANK[s]) return s;
  return ALIASES[s] ?? 'WARNING';
}

// normalizeFailOn(raw) -> 'ERROR' | 'WARNING' | 'INFO', or throws.
// Unlike normalizeSeverity this is strict: a typo in the input must not
// quietly turn the gate off.
export function normalizeFailOn(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  if (RANK[s]) return s;
  throw new Error(`invalid fail_on '${raw ?? ''}'. Expected one of: ${TIERS.join(', ')}.`);
}

function assertSemgrepJson(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json) || !Array.isArray(json.results)) {
    throw new Error('expected a JSON object with a "results" array — this does not look like semgrep JSON output');
  }
}

// extractFindings(semgrepJson) -> findings, most severe first:
//   {severity, rule, file, line, message, cwe, url}
export function extractFindings(json) {
  assertSemgrepJson(json);
  const findings = json.results.map((r) => {
    const meta = r.extra?.metadata ?? {};
    const cwe = Array.isArray(meta.cwe) ? meta.cwe[0] : meta.cwe;
    const source = typeof meta.source === 'string' && meta.source.startsWith('https://semgrep.dev/') ? meta.source : null;
    return {
      severity: normalizeSeverity(r.extra?.severity),
      rule: String(r.check_id ?? '(unknown rule)'),
      file: String(r.path ?? '(unknown file)'),
      line: Number.isInteger(r.start?.line) ? r.start.line : null,
      message: String(r.extra?.message ?? '').replace(/\s+/g, ' ').trim(),
      // "CWE-79: Improper …" -> "CWE-79"
      cwe: typeof cwe === 'string' ? (cwe.match(/^CWE-\d+/)?.[0] ?? null) : null,
      url: source,
    };
  });
  findings.sort(
    (a, b) => RANK[b.severity] - RANK[a.severity] || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.rule.localeCompare(b.rule),
  );
  return findings;
}

// countBySeverity(findings) -> {ERROR, WARNING, INFO}
export function countBySeverity(findings) {
  return Object.fromEntries(TIERS.map((t) => [t, findings.filter((f) => f.severity === t).length]));
}

// scanErrors(semgrepJson) -> {total, fatal, warnings}: problems Semgrep hit
// while scanning (a file it could not parse, a rule that timed out). They do
// not fail the check, but they mean part of the code was not analyzed.
export function scanErrors(json) {
  const errors = Array.isArray(json.errors) ? json.errors : [];
  const fatal = errors.filter((e) => String(e.level ?? '').toLowerCase() === 'error').length;
  return { total: errors.length, fatal, warnings: errors.length - fatal };
}

// summarizeFindings(findings, failOn, json) -> {total, counts, atOrAbove,
// failOn, scannedFiles, scanErrors}
export function summarizeFindings(findings, failOn, json) {
  const threshold = normalizeFailOn(failOn);
  return {
    total: findings.length,
    counts: countBySeverity(findings),
    atOrAbove: findings.filter((f) => RANK[f.severity] >= RANK[threshold]).length,
    failOn: threshold,
    // paths.scanned is every file Semgrep looked at; null if the field is missing.
    scannedFiles: Array.isArray(json.paths?.scanned) ? json.paths.scanned.length : null,
    scanErrors: scanErrors(json),
  };
}

// compactFindings(findings, {maxItems}) -> {total, counts, findings}
// Rule, severity, file and line only. The message can quote the matched code,
// so it never goes into a file the AI review reads.
export function compactFindings(findings, { maxItems = 50 } = {}) {
  return {
    total: findings.length,
    counts: countBySeverity(findings),
    findings: findings.slice(0, maxItems).map((f) => ({ severity: f.severity, rule: f.rule, file: f.file, line: f.line })),
  };
}

const HEADERS = ['Severity', 'Rule', 'Location', 'Message'];
const shortRule = (rule) => rule.split('.').pop() || rule;
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const mdCell = (text) => String(text).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
const where = (f) => (f.line ? `${f.file}:${f.line}` : f.file);

// formatFindingsMarkdown(findings) -> markdown table for $GITHUB_STEP_SUMMARY.
export function formatFindingsMarkdown(findings, { maxRows = 100 } = {}) {
  if (findings.length === 0) return 'No findings.';
  const rows = findings.slice(0, maxRows).map((f) => {
    const rule = f.url ? `[${mdCell(shortRule(f.rule))}](${f.url})` : `\`${mdCell(shortRule(f.rule))}\``;
    const cwe = f.cwe ? ` (${f.cwe})` : '';
    return `| ${f.severity} | ${rule}${cwe} | \`${mdCell(where(f))}\` | ${mdCell(clip(f.message, 200))} |`;
  });
  const table = [`| ${HEADERS.join(' | ')} |`, `|${HEADERS.map(() => '---').join('|')}|`, ...rows].join('\n');
  if (findings.length > maxRows) {
    return `${table}\n\n_${findings.length - maxRows} more finding(s) not shown — see the uploaded SARIF artifact._`;
  }
  return table;
}

// formatFindingsText(findings) -> column-aligned plain text for a step log.
export function formatFindingsText(findings) {
  if (findings.length === 0) return 'No findings.';
  const rows = findings.map((f) => [f.severity, f.rule, where(f), clip(f.message, 120)]);
  const widths = HEADERS.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(HEADERS), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

// formatSummaryMarkdown(summary, findings) -> the job summary section: the
// counts per level, how many files were scanned, any scan problems, and the
// findings table when there are findings.
export function formatSummaryMarkdown(summary, findings) {
  const e = summary.scanErrors;
  const files = summary.scannedFiles ?? 'an unknown number of';
  const note = e.total > 0
    ? `\n\nSemgrep reported ${e.total} problem(s) while scanning (${e.warnings} warning, ${e.fatal} error): some code may not have been analyzed.`
    : '';
  const lines = [
    '### SAST (Semgrep)',
    '| Severity | Count |',
    '|---|---|',
    `| Error (blocking by default) | ${summary.counts.ERROR} |`,
    `| Warning | ${summary.counts.WARNING} |`,
    `| Info | ${summary.counts.INFO} |`,
    '',
    `Scanned ${files} file(s). Fails on: ${summary.failOn} and above — ${summary.atOrAbove} finding(s) at/above.${note}`,
  ];
  // Shown on a pass too: findings below the blocking level are still worth reading.
  if (findings.length > 0) lines.push('#### Findings', formatFindingsMarkdown(findings));
  return lines.join('\n');
}

// stripSnippets(sarif) -> JSON text of the same SARIF without source code.
// Semgrep copies the matched lines into every result (region.snippet,
// contextRegion.snippet). GitHub code scanning shows the code from the
// repository itself, so the snippets only matter in the retained artifact,
// where a hard-coded credential on a flagged line would otherwise sit
// downloadable for 30 days. The input object is not modified.
export function stripSnippets(sarif) {
  return JSON.stringify(sarif, (key, value) => (key === 'snippet' || key === 'contextRegion' ? undefined : value));
}

const LEVEL = { ERROR: 'error', WARNING: 'warning', INFO: 'notice' };

// formatAnnotations(findings, {max}) -> workflow-command lines, most severe first.
export function formatAnnotations(findings, { max = 15 } = {}) {
  return findings.slice(0, max).map((f) => {
    const loc = `file=${escapeProperty(f.file)}${f.line ? `,line=${f.line}` : ''}`;
    return `::${LEVEL[f.severity]} ${loc},title=${escapeProperty(`SAST ${f.severity}: ${shortRule(f.rule)}`)}::${escapeData(clip(f.message, 300))}`;
  });
}

// writeReport(json, failOn, outDir) -> {summary, annotations}: parses once and
// writes every file the SAST action needs (see the usage block above).
export function writeReport(json, failOn, outDir) {
  const findings = extractFindings(json);
  const summary = summarizeFindings(findings, failOn, json);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'summary.md'), formatSummaryMarkdown(summary, findings));
  writeFileSync(join(outDir, 'findings.txt'), formatFindingsText(findings));
  writeFileSync(join(outDir, 'sast-findings.json'), JSON.stringify(compactFindings(findings)));
  writeFileSync(
    join(outDir, 'report.env'),
    `scanned=${summary.scannedFiles ?? 'unknown'}\ntotal=${summary.total}\nat_or_above=${summary.atOrAbove}\n`,
  );
  return { summary, annotations: formatAnnotations(findings) };
}

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

function main() {
  const [, , first, second, third] = process.argv;

  if (first === 'strip-snippets') {
    if (!second || !third) fail('usage: node parse-semgrep-results.mjs strip-snippets <sarif-in> <sarif-out>');
    try {
      writeFileSync(third, stripSnippets(JSON.parse(readFileSync(second, 'utf8'))));
    } catch (err) {
      fail(`could not strip snippets from '${second}': ${err.message}`);
    }
    return;
  }

  if (!first || !second || !third) fail('usage: node parse-semgrep-results.mjs <semgrep-json> <fail-on> <out-dir>');
  try {
    normalizeFailOn(second);
  } catch (err) {
    fail(err.message); // before reading the file, so a typo is not reported as a parse error
  }
  let text;
  try {
    text = readFileSync(first, 'utf8');
  } catch (err) {
    fail(`could not read semgrep results file '${first}': ${err.message}`);
  }
  try {
    writeReport(JSON.parse(text), second, third).annotations.forEach((l) => console.log(l));
  } catch (err) {
    fail(`could not parse semgrep results file '${first}': ${err.message}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
