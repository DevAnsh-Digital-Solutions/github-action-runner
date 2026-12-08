#!/usr/bin/env node
// scripts/notion-ticket.mjs
//
// Links a pull request to its Notion ticket. Used by
// .github/actions/notion-ticket/action.yml (the "Notion Ticket" check) and by
// .github/actions/llm-review/action.yml (which gives the ticket to the AI
// review). Unit-tested in tests/test_notion-ticket.mjs.
//
// Usage (configuration comes from environment variables; the PR title, branch
// and description are read from the event file GITHUB_EVENT_PATH, never from
// a shell argument, because they are untrusted):
//   node notion-ticket.mjs check          the check: find the ticket, write
//                                         ticket-result.json (ID, URL and
//                                         status only) and ticket-comment.md
//                                         to OUTPUT_DIR. Exits 1 when the
//                                         ticket is required and missing, and
//                                         on a configuration error.
//   node notion-ticket.mjs fetch          for the AI review: write the whole
//                                         ticket (title, criteria, text) to
//                                         TICKET_FILE. Always exits 0: the
//                                         review is advisory, so a problem is
//                                         a warning and the file says why.
//   node notion-ticket.mjs post <file>    create or update the marked PR comment
//                                         (the PR-template comment), keeping
//                                         the boxes the author ticked.
//
// How a PR names its ticket, first match wins:
//   1. the ticket ID in the PR title          "[TASK-142] Fix login"
//   2. the ticket ID in the branch name       feature/task-142-login
//   3. a Notion page link in the description  https://www.notion.so/…-<32 hex>
//   4. the ticket ID in the description
// The ID is the database's "Unique ID" property (prefix + number). Only the
// prefix and digits are matched, so nothing else from the PR text is used.
//
// Notion API version: pinned to 2022-06-28, the version whose database
// endpoints (GET /databases/{id}, POST /databases/{id}/query) this file uses.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scrub } from './llm-client.mjs';
import { sanitize, upsertComment } from './check-results.mjs';

export const MARKER = '<!-- central-ci-notion-ticket -->';
export const NOTION_VERSION = '2022-06-28';
const NOTION_API = 'https://api.notion.com/v1';
export const DETAILS = ['auto', 'full', 'link'];
// Statuses a lookup can end in. found: the ticket was read. no-ref: the PR
// names no ticket. not-found: it names one that is not in the database.
// skipped: the lookup did not apply (not a PR, exempt author, fork PR
// without the Notion secret). error: Notion could not be reached.
export const STATUSES = ['found', 'no-ref', 'not-found', 'skipped', 'error'];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

// NotionError: kind 'config' is a setup problem the consumer must fix (bad
// token, database not shared, wrong property); kind 'transient' is Notion
// being down or rate limiting after retries.
export class NotionError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

// ---------------------------------------------------------------------------
// Finding the ticket reference in the PR
// ---------------------------------------------------------------------------

// normalizeId(text) -> 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' or null.
// Notion IDs are 32 hex digits, written with or without dashes.
export function normalizeId(text) {
  const hex = String(text ?? '').replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// idPattern(prefix) -> RegExp matching PREFIX-123 (or PREFIX_123), case
// ignored, not glued to a longer word or number on either side.
export function idPattern(prefix) {
  const p = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9])${p}[-_](\\d{1,9})(?![0-9])`, 'i');
}

// notionLinkPageId(text) -> the page ID of the first Notion page link, or null.
// A link that opens a page over a database view carries it in ?p=<id>;
// otherwise it is the 32 hex digits at the end of the path.
export function notionLinkPageId(text) {
  const links = String(text ?? '').match(/https:\/\/(?:[a-z0-9-]+\.)*notion\.(?:so|site)\/[^\s)\]>"'<]+/gi) ?? [];
  for (const link of links) {
    const peek = link.match(/[?&]p=([0-9a-f]{32})(?![0-9a-f])/i);
    if (peek) return normalizeId(peek[1]);
    const path = link.split(/[?#]/)[0];
    const tail = path.match(/([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i);
    if (tail) return normalizeId(tail[1]);
  }
  return null;
}

// findTicketRef({title, branch, body}, prefix) ->
//   {kind: 'id', number, text, source} | {kind: 'page', pageId, source} | null
// prefix may be empty (the database has no unique ID property): then only a
// Notion link in the description can name the ticket.
export function findTicketRef({ title = '', branch = '', body = '' }, prefix) {
  const re = prefix ? idPattern(prefix) : null;
  const byId = (text, source) => {
    const m = re ? String(text ?? '').match(re) : null;
    return m ? { kind: 'id', number: Number(m[1]), text: `${prefix.toUpperCase()}-${Number(m[1])}`, source } : null;
  };
  const pageId = notionLinkPageId(body);
  return byId(title, 'PR title')
    ?? byId(branch, 'branch name')
    ?? (pageId ? { kind: 'page', pageId, source: 'PR description (Notion link)' } : null)
    ?? byId(body, 'PR description');
}

// ---------------------------------------------------------------------------
// The pull request (from the event file)
// ---------------------------------------------------------------------------

// prFromEvent(event) -> {title, branch, body, number, author, isFork,
// visibility} or null when the event is not a pull request.
export function prFromEvent(event) {
  const pr = event?.pull_request;
  if (!pr) return null;
  const headRepo = pr.head?.repo?.full_name ?? null;
  const baseRepo = pr.base?.repo?.full_name ?? null;
  const repo = event.repository ?? {};
  return {
    title: String(pr.title ?? ''),
    branch: String(pr.head?.ref ?? ''),
    body: String(pr.body ?? ''),
    number: pr.number,
    author: String(pr.user?.login ?? ''),
    // A deleted fork has no head repo: still a fork, still no secrets.
    isFork: !headRepo || headRepo !== baseRepo,
    visibility: repo.visibility ?? (repo.private === false ? 'public' : 'private'),
  };
}

// resolveDetails(mode, visibility) -> 'full' | 'link'. 'auto' shows the
// ticket's content only on a repo that is not public, because PR comments,
// job summaries and artifacts of a public repo are world-readable.
export function resolveDetails(mode, visibility) {
  if (!DETAILS.includes(mode)) throw new NotionError('config', `notion_ticket_details must be one of: ${DETAILS.join(', ')} (got '${mode}')`);
  if (mode !== 'auto') return mode;
  return visibility === 'public' ? 'link' : 'full';
}

// ---------------------------------------------------------------------------
// Notion API
// ---------------------------------------------------------------------------

// notionClient({token, fetchImpl, sleep, timeoutMs, retries}) -> {request}
// request(method, path, body) -> parsed JSON. Retries rate limits (429, with
// Notion's Retry-After) and server errors; throws NotionError otherwise.
export function notionClient({ token, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs = 30000, retries = 3 }) {
  const headers = {
    authorization: `Bearer ${token}`,
    'notion-version': NOTION_VERSION,
    'content-type': 'application/json',
  };
  async function request(method, path, body) {
    for (let attempt = 1; ; attempt += 1) {
      let res;
      try {
        res = await fetchImpl(`${NOTION_API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
      } catch (e) {
        if (attempt < retries) { await sleep(1000 * attempt); continue; }
        throw new NotionError('transient', `could not reach the Notion API (${method} ${path}): ${scrub(e.message, token)}`);
      }
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      if (res.ok) return json;
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const after = Number(res.headers?.get?.('retry-after'));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 1000 * attempt);
        continue;
      }
      const detail = scrub(json?.message ?? text.slice(0, 200), token);
      const err = new NotionError(res.status === 429 || res.status >= 500 ? 'transient' : 'config', `Notion API ${method} ${path} returned HTTP ${res.status} (${json?.code ?? 'no code'}): ${detail}`);
      err.status = res.status;
      throw err;
    }
  }
  return { request };
}

// readSchema(database, {idProperty, statusProperty}) ->
//   {idProperty, prefix, statusProperty}
// Picks the ticket ID property (type "unique_id") and the status property.
// A named property must exist with the right type; an unnamed one is found
// automatically when there is exactly one candidate.
export function readSchema(database, { idProperty = '', statusProperty = '' } = {}) {
  const props = database?.properties ?? {};
  const ofType = (type) => Object.entries(props).filter(([, p]) => p?.type === type).map(([name]) => name);
  const pick = (wanted, type, label, input) => {
    if (wanted) {
      if (!props[wanted]) throw new NotionError('config', `the ticket database has no property named '${wanted}' (${input}). Its properties: ${Object.keys(props).join(', ') || 'none'}`);
      if (props[wanted].type !== type) throw new NotionError('config', `property '${wanted}' (${input}) is of type '${props[wanted].type}', not '${type}'`);
      return wanted;
    }
    const found = ofType(type);
    if (found.length > 1) throw new NotionError('config', `the ticket database has ${found.length} ${label} properties (${found.join(', ')}); set ${input} to the one to use`);
    return found[0] ?? null;
  };
  const id = pick(idProperty, 'unique_id', 'Unique ID', 'notion_id_property');
  const status = pick(statusProperty, 'status', 'Status', 'notion_status_property');
  return { idProperty: id, prefix: id ? (props[id].unique_id?.prefix ?? '') : '', statusProperty: status };
}

// propertyText(property) -> its value as plain text ('' if empty/unknown).
export function propertyText(p) {
  if (!p) return '';
  const rich = (arr) => (arr ?? []).map((t) => t?.plain_text ?? '').join('');
  switch (p.type) {
    case 'title': return rich(p.title);
    case 'rich_text': return rich(p.rich_text);
    case 'status': return p.status?.name ?? '';
    case 'select': return p.select?.name ?? '';
    case 'multi_select': return (p.multi_select ?? []).map((o) => o?.name ?? '').filter(Boolean).join(', ');
    case 'unique_id': return p.unique_id?.number == null ? '' : `${p.unique_id.prefix ? `${p.unique_id.prefix}-` : ''}${p.unique_id.number}`;
    default: return '';
  }
}

// blockLine(block, depth) -> {type, text, depth, level, checked}
export function blockLine(b, depth) {
  const body = b?.[b?.type] ?? {};
  let text = (body.rich_text ?? []).map((t) => t?.plain_text ?? '').join('');
  if (b?.type === 'child_page' || b?.type === 'child_database') text = body.title ?? '';
  const level = /^heading_([123])$/.exec(b?.type ?? '')?.[1];
  return { type: b?.type ?? 'unknown', text, depth, level: level ? Number(level) : null, checked: b?.type === 'to_do' ? Boolean(body.checked) : null };
}

// fetchBlocks(client, pageId, {maxDepth, maxBlocks}) -> {lines, truncated}
// The page's content, depth first, as flat lines. Sub-pages and inline
// databases are separate documents and are not read.
export async function fetchBlocks(client, pageId, { maxDepth = 3, maxBlocks = 400 } = {}) {
  const lines = [];
  let truncated = false;
  async function walk(id, depth) {
    let cursor = null;
    do {
      const q = `?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`;
      const r = await client.request('GET', `/blocks/${id}/children${q}`);
      for (const b of r?.results ?? []) {
        if (lines.length >= maxBlocks) { truncated = true; return; }
        lines.push(blockLine(b, depth));
        if (b.has_children && !['child_page', 'child_database'].includes(b.type)) {
          if (depth + 1 < maxDepth) await walk(b.id, depth + 1);
          else truncated = true;
        }
        if (truncated) return;
      }
      cursor = r?.has_more ? r.next_cursor : null;
    } while (cursor);
  }
  await walk(pageId, 0);
  return { lines, truncated };
}

const LIST_TYPES = ['bulleted_list_item', 'numbered_list_item', 'to_do'];
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

// extractCriteria(lines, {heading, max}) -> {criteria: [{text, checked}], total, source}
// The acceptance criteria are the list items under the first heading whose
// text contains `heading` (case ignored), up to the next heading of the same
// or a higher level; nested sub-items are left out. With no such heading (or
// no list under it), every to-do item on the page counts instead.
export function extractCriteria(lines, { heading = 'Acceptance criteria', max = 20 } = {}) {
  const isHeading = (l) => l.level !== null;
  const want = heading.trim().toLowerCase();
  const start = want ? lines.findIndex((l) => isHeading(l) && l.text.toLowerCase().includes(want)) : -1;
  let picked = [];
  let source = 'none';
  if (start !== -1) {
    const h = lines[start];
    let base = null;
    for (const l of lines.slice(start + 1)) {
      if (isHeading(l) && l.depth <= h.depth && l.level <= h.level) break;
      if (!LIST_TYPES.includes(l.type) || !l.text.trim()) continue;
      // The first item sets the level: items under a toggle heading are one
      // deeper than the heading, items under a plain heading are siblings.
      base ??= l.depth;
      if (l.depth === base) picked.push(l);
    }
    if (picked.length > 0) source = 'heading';
  }
  if (picked.length === 0) {
    picked = lines.filter((l) => l.type === 'to_do' && l.text.trim());
    if (picked.length > 0) source = 'todo';
  }
  return { criteria: picked.slice(0, max).map((l) => ({ text: clean(l.text, 300), checked: l.checked })), total: picked.length, source };
}

// pageText(lines, maxBytes) -> {text, truncated}: the page as markdown-ish
// plain text for the model, cut at maxBytes.
export function pageText(lines, maxBytes) {
  const out = [];
  for (const l of lines) {
    const t = l.text.replace(/\r/g, '');
    if (!t.trim() && l.type !== 'divider') continue;
    const pad = '  '.repeat(l.depth);
    if (l.level) out.push(`${'#'.repeat(l.level)} ${t}`);
    else if (l.type === 'to_do') out.push(`${pad}- [${l.checked ? 'x' : ' '}] ${t}`);
    else if (l.type === 'bulleted_list_item' || l.type === 'toggle') out.push(`${pad}- ${t}`);
    else if (l.type === 'numbered_list_item') out.push(`${pad}1. ${t}`);
    else if (l.type === 'quote' || l.type === 'callout') out.push(`${pad}> ${t}`);
    else if (l.type === 'divider') out.push('---');
    else out.push(`${pad}${t}`);
  }
  const text = out.join('\n');
  if (Buffer.byteLength(text) <= maxBytes) return { text, truncated: false };
  // Cut on a character boundary, never inside a multi-byte character.
  let cut = Buffer.from(text).subarray(0, maxBytes).toString('utf8').replace(/�$/, '');
  cut = cut.slice(0, cut.lastIndexOf('\n') > 0 ? cut.lastIndexOf('\n') : cut.length);
  return { text: `${cut}\n[… ticket text cut here: size limit …]`, truncated: true };
}

// safeUrl(url) -> the URL if it is a Notion page URL, else null, so a
// rendered link can only ever point at Notion.
export function safeUrl(url) {
  return /^https:\/\/(?:www\.notion\.so|[a-z0-9-]+\.notion\.site)\/[A-Za-z0-9/_.~%-]+(?:\?[A-Za-z0-9=&_.~%-]*)?$/.test(String(url ?? '')) ? url : null;
}

// lookupTicket({client, databaseId, pr, settings}) -> result
// settings: {idProperty, idPrefix, statusProperty, criteriaHeading, maxCriteria, maxBytes}
// result: {status, reason, ref, id, url, title, ticketStatus, criteria,
//          criteriaTotal, criteriaSource, text, textTruncated}
// Throws NotionError for setup problems and outages.
export async function lookupTicket({ client, databaseId, pr, settings }) {
  const db = normalizeId(databaseId);
  if (!db) throw new NotionError('config', `notion_database_id '${databaseId}' is not a Notion database ID (32 hex digits, from the database's URL)`);
  let database;
  try {
    database = await client.request('GET', `/databases/${db}`);
  } catch (e) {
    if (e.status === 401) throw new NotionError('config', 'the Notion token was rejected (HTTP 401). Check the NOTION_TOKEN secret holds the integration\'s current "Internal Integration Secret".');
    if (e.status === 404) throw new NotionError('config', `the ticket database ${db} was not found. Share it with your integration: open the database in Notion → ••• → Connections → add the integration. (${e.message})`);
    throw e;
  }
  const schema = readSchema(database, settings);
  const prefix = settings.idPrefix || schema.prefix;
  const ref = findTicketRef(pr, prefix);
  const base = { ref: ref ? { kind: ref.kind, text: ref.text ?? null, source: ref.source } : null };
  if (!ref) {
    const how = prefix ? `the ticket ID (${prefix.toUpperCase()}-123) in the PR title or branch name, or a Notion link in the description` : 'a Notion link to the ticket in the PR description';
    return { status: 'no-ref', reason: `no ticket found in the PR: add ${how}`, ...base };
  }

  let page;
  if (ref.kind === 'id') {
    if (!schema.idProperty) throw new NotionError('config', 'notion_id_prefix is set but the ticket database has no Unique ID property to look the number up in');
    const r = await client.request('POST', `/databases/${db}/query`, { filter: { property: schema.idProperty, unique_id: { equals: ref.number } }, page_size: 1 });
    page = r?.results?.[0];
    if (!page) return { status: 'not-found', reason: `${ref.text} (from the ${ref.source}) is not in the ticket database`, ...base };
  } else {
    try {
      page = await client.request('GET', `/pages/${ref.pageId}`);
    } catch (e) {
      if (e.status === 404 || e.status === 400) return { status: 'not-found', reason: `the Notion link in the PR description is not a page the integration can open (${e.status})`, ...base };
      throw e;
    }
    const parent = page?.parent?.type === 'database_id' ? normalizeId(page.parent.database_id) : null;
    if (parent !== db) return { status: 'not-found', reason: 'the Notion link in the PR description is not a page of the ticket database', ...base };
  }
  if (page.archived || page.in_trash) return { status: 'not-found', reason: `${ref.text ?? 'the linked ticket'} is archived or in the trash in Notion`, ...base };

  const props = page.properties ?? {};
  const titleProp = Object.values(props).find((p) => p?.type === 'title');
  const id = (schema.idProperty && propertyText(props[schema.idProperty])) || ref.text || page.id.replace(/-/g, '').slice(0, 8);
  const { lines, truncated } = await fetchBlocks(client, page.id);
  const crit = extractCriteria(lines, { heading: settings.criteriaHeading, max: settings.maxCriteria });
  const body = pageText(lines, settings.maxBytes);
  return {
    status: 'found', reason: '', ...base,
    id: clean(id, 40),
    url: safeUrl(page.url),
    title: clean(propertyText(titleProp), 200),
    ticketStatus: schema.statusProperty ? clean(propertyText(props[schema.statusProperty]), 60) : '',
    // Optional: a database without this property simply has no ticket type.
    ticketType: settings.typeProperty && props[settings.typeProperty] ? clean(propertyText(props[settings.typeProperty]), 60) : '',
    criteria: crit.criteria,
    criteriaTotal: crit.total,
    criteriaSource: crit.source,
    text: body.text,
    textTruncated: body.truncated || truncated,
  };
}

// publicResult(result, {required}) -> the fields safe to upload as an
// artifact on any repo (no title, criteria or text): read by CI Result and
// the AI review's table.
export function publicResult(result, { required = false } = {}) {
  return {
    status: result.status,
    reason: result.reason ?? '',
    id: result.id ?? result.ref?.text ?? null,
    url: result.url ?? null,
    criteriaTotal: result.criteriaTotal ?? 0,
    required,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const bare = (s) => sanitize(s).replace(/[[\]`]/g, '');

// ticketLink(result, details) -> '[TASK-142 — Title](url)' (or without the
// title in link mode, or without the link when Notion gave no usable URL).
export function ticketLink(result, details) {
  const label = details === 'full' && result.title ? `${bare(result.id)} — ${bare(result.title)}` : bare(result.id ?? 'ticket');
  return result.url ? `[${label}](${result.url})` : `**${label}**`;
}

// The PR template the ticket comment follows. Type and Checklist wording is
// the template's own; the ticks are set below.
export const CHANGE_TYPES = {
  bug: 'Bug fix (non-breaking change that fixes an issue)',
  feature: 'New feature (non-breaking change that adds functionality)',
  breaking: 'Breaking change (fix or feature that would cause existing functionality to not work as expected)',
  docs: 'Documentation update / Refactoring',
};
export const AUTHOR_CHECKLIST = [
  'My code follows the style guidelines of this project',
  'I have performed a self-review of my own code',
  'I have commented my code, particularly in hard-to-understand areas',
  'I have made corresponding changes to the documentation',
];
// Marks a section whose boxes are the author's to tick: a refresh of the
// comment keeps the ticks there (mergeAuthorTicks) instead of clearing them.
export const AUTHOR_TICKS = '<!-- author-ticks -->';

// Conventional-commit prefixes in the PR title, and words in the ticket's
// type, that map to a Type of Change box.
const TITLE_TYPES = { fix: ['bug'], bugfix: ['bug'], hotfix: ['bug'], feat: ['feature'], feature: ['feature'], docs: ['docs'], doc: ['docs'], refactor: ['docs'] };
const TICKET_TYPE_WORDS = [[/breaking/i, 'breaking'], [/bug|fix|defect|incident/i, 'bug'], [/feature|story|enhancement|improvement/i, 'feature'], [/doc|refactor|chore|tech[\s-]?debt/i, 'docs']];

// changeTypes(pr, ticketType) -> {types: ['feature', ...], source} from the
// PR title's prefix ("feat:", "fix(api)!:", after an optional "[TASK-1]"),
// else from the ticket's type; {types: [], source: ''} when neither says.
export function changeTypes(pr, ticketType = '') {
  const m = /^\s*(?:\[[^\]]*\]\s*)?([a-z]+)(?:\([^)]*\))?(!)?:/i.exec(pr?.title ?? '');
  if (m) {
    const types = new Set(TITLE_TYPES[m[1].toLowerCase()] ?? []);
    if (m[2] || /BREAKING[ -]CHANGE/.test(pr?.body ?? '')) types.add('breaking');
    if (types.size > 0) return { types: [...types], source: `the PR title (\`${m[1].toLowerCase()}${m[2] ?? ''}:\`)` };
  }
  const fromTicket = [...new Set(TICKET_TYPE_WORDS.filter(([re]) => re.test(ticketType)).map(([, t]) => t))];
  if (fromTicket.length > 0) return { types: fromTicket, source: `the ticket's type (${bare(ticketType)})` };
  return { types: [], source: '' };
}

// renderTicketComment(result, {details, required, sha, pr, aiReview, ai,
// aiNote, testsPassed}) -> the ticket PR comment, in the PR-template shape:
// Description, Type of Change, How Has This Been Tested?, Acceptance
// criteria, Checklist.
//   aiReview: the AI review is on, so it fills Description and the tests in
//             later (the check posts the comment first, with placeholders).
//   ai:       {summary, tests: [{file, name}], types} from the AI review, or
//             null. aiNote: why the AI review left them empty (no model call).
//   testsPassed: the Unit tests check passed on this commit (ticks the tests).
export function renderTicketComment(result, { details, required = false, sha, pr = null, aiReview = false, ai = null, aiNote = '', testsPassed = false } = {}) {
  const pending = (what) => (aiNote ? `_Not filled in: ${sanitize(aiNote)}._`
    : (aiReview ? `_The AI review fills in ${what} once it has run. If it does not run, add it to the PR description._`
      : `_Not filled in automatically (the AI review is off): add ${what} to the PR description._`));
  const lines = [MARKER, '## Description', '', ai?.summary ? sanitize(ai.summary) : pending('a summary of the changes'), ''];

  if (result.status === 'found') {
    lines.push(`Fixes ${ticketLink(result, details)}${result.ticketStatus && details === 'full' ? ` · Notion status: ${bare(result.ticketStatus)}` : ''}`);
  } else if (result.status === 'error') {
    lines.push(`⚠️ **Could not read the ticket:** ${sanitize(result.reason)}`);
  } else {
    lines.push(`${required ? '❌' : '⚠️'} **No linked ticket:** ${sanitize(result.reason)}`);
    if (required) lines.push('', 'This repository requires a ticket: the **Notion Ticket** check fails until the PR names one. Edit the PR title (or push again) to re-run it.');
  }

  const fixed = changeTypes(pr, result.ticketType ?? '');
  const type = fixed.types.length > 0 ? fixed : { types: ai?.types ?? [], source: ai?.types?.length ? 'the AI review (a suggestion)' : '' };
  lines.push('', '## Type of Change');
  if (type.types.length === 0) lines.push(AUTHOR_TICKS);
  lines.push('');
  for (const [key, label] of Object.entries(CHANGE_TYPES)) lines.push(`- [${type.types.includes(key) ? 'x' : ' '}] ${label}`);
  lines.push('', type.source ? `<sub>Ticked from ${type.source}.</sub>` : '<sub>Nothing in the PR title or the ticket says which: tick the one that applies.</sub>');

  lines.push('', '## How Has This Been Tested?', '');
  if (ai && ai.tests.length > 0) {
    for (const t of ai.tests) lines.push(`- [${testsPassed ? 'x' : ' '}] ${t.file ? `\`${bare(t.file)}\` — ` : ''}${sanitize(t.name)}`);
    lines.push('', `<sub>Tests in this PR's changes, listed by the AI review. ${testsPassed ? 'Ticked because the Unit tests check passed on this commit.' : 'Not ticked: the Unit tests check did not pass, or did not run.'}</sub>`);
  } else if (ai) {
    lines.push("_The AI review found no added or changed tests in this PR's changes._");
  } else {
    lines.push(pending('the tests'));
  }

  if (result.status === 'found') {
    if (details === 'link') {
      lines.push('', `## Acceptance criteria (${result.criteriaTotal})`, '', "_Not shown because this repository is public (`notion_ticket_details`): see the ticket._");
    } else if (result.criteria.length > 0) {
      lines.push('', `## Acceptance criteria (${result.criteriaTotal})`, '');
      for (const c of result.criteria) lines.push(`- [${c.checked ? 'x' : ' '}] ${sanitize(c.text)}`);
      if (result.criteriaTotal > result.criteria.length) lines.push(`- …and ${result.criteriaTotal - result.criteria.length} more in the ticket`);
      lines.push('', aiReview || ai ? '<sub>Ticks come from Notion. The AI review judges each criterion against the code in its own comment.</sub>' : '<sub>Ticks come from Notion.</sub>');
    } else {
      lines.push('', '## Acceptance criteria', '', '_None found in the ticket. Add an "Acceptance criteria" heading with a list under it, or to-do items, to list them here._');
    }
  }

  lines.push('', '## Checklist', AUTHOR_TICKS, '');
  for (const item of AUTHOR_CHECKLIST) lines.push(`- [ ] ${item}`);
  lines.push('', '---', `<sub>From Notion${ai ? ' and the AI review' : ''}${sha ? ` · commit \`${String(sha).slice(0, 7)}\`` : ''} · refreshed on each push; your ticks under Checklist (and Type of Change, when left to you) are kept.</sub>`);
  return lines.join('\n');
}

// mergeAuthorTicks(oldBody, newBody) -> newBody with the boxes the author
// ticked in oldBody ticked again, in sections marked AUTHOR_TICKS only (the
// same heading and the same item text). Everything else is the bot's.
export function mergeAuthorTicks(oldBody, newBody) {
  if (!oldBody) return newBody;
  const walk = (body, fn) => {
    let heading = '';
    let author = false;
    return body.split('\n').map((line) => {
      if (line.startsWith('## ')) { heading = line; author = false; } else if (line.trim() === AUTHOR_TICKS) author = true;
      return fn(line, heading, author);
    });
  };
  const ticked = new Set();
  walk(oldBody, (line, heading, author) => {
    const m = /^- \[[xX]\] (.*)$/.exec(line);
    if (author && m) ticked.add(`${heading}\n${m[1].trim()}`);
    return line;
  });
  return walk(newBody, (line, heading, author) => {
    const m = /^- \[ \] (.*)$/.exec(line);
    return author && m && ticked.has(`${heading}\n${m[1].trim()}`) ? `- [x] ${m[1]}` : line;
  }).join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const fail = (message) => {
  console.error(`::error::${message}`);
  process.exit(1);
};

function intEnv(name, { min = 1 } = {}) {
  const raw = process.env[name];
  const n = Number(raw);
  if (raw === undefined || raw === '' || !Number.isInteger(n) || n < min) fail(`${name} must be an integer >= ${min}, got '${raw ?? ''}'`);
  return n;
}

function boolEnv(name) {
  const v = process.env[name];
  if (v !== 'true' && v !== 'false') fail(`${name} must be 'true' or 'false', got '${v ?? ''}'`);
  return v === 'true';
}

function settingsFromEnv() {
  const prefix = (process.env.NOTION_ID_PREFIX ?? '').trim();
  if (prefix && !/^[A-Za-z][A-Za-z0-9]{0,19}$/.test(prefix)) fail(`NOTION_ID_PREFIX must be letters and digits, starting with a letter (got '${prefix}')`);
  return {
    idProperty: (process.env.NOTION_ID_PROPERTY ?? '').trim(),
    idPrefix: prefix,
    statusProperty: (process.env.NOTION_STATUS_PROPERTY ?? '').trim(),
    typeProperty: (process.env.NOTION_TYPE_PROPERTY ?? '').trim(),
    criteriaHeading: (process.env.NOTION_CRITERIA_HEADING ?? '').trim(),
    maxCriteria: intEnv('NOTION_MAX_CRITERIA'),
    maxBytes: intEnv('NOTION_MAX_TICKET_KB') * 1024,
  };
}

function readEvent() {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path || !existsSync(path)) fail(`the event file GITHUB_EVENT_PATH ('${path ?? ''}') was not found; this script runs inside GitHub Actions`);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    return fail(`could not read the event file: ${e.message}`);
  }
}

// skipReason(pr, {token, exemptAuthors}) -> why the lookup does not apply, or ''.
function skipReason(pr, { token, exemptAuthors }) {
  if (!pr) return `not a pull request (this run is '${process.env.GITHUB_EVENT_NAME ?? 'unknown'}'): the ticket check only runs on pull requests`;
  if (exemptAuthors.includes(pr.author.toLowerCase())) return `PR author ${pr.author} is exempt (notion_exempt_authors)`;
  if (!token && pr.isFork) return 'PR from a fork: GitHub does not give fork PRs the NOTION_TOKEN secret, so the ticket could not be read';
  return '';
}

async function resolve({ settings, pr }) {
  const token = process.env.NOTION_TOKEN ?? '';
  const exemptAuthors = (process.env.NOTION_EXEMPT_AUTHORS ?? '').split(/[\n,]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const skip = skipReason(pr, { token, exemptAuthors });
  if (skip) {
    // A fork PR cannot be checked in Notion, but whether it names a ticket at
    // all needs no secret when the prefix is known.
    if (pr && !token && pr.isFork && settings.idPrefix) {
      const ref = findTicketRef(pr, settings.idPrefix);
      return ref
        ? { status: 'skipped', reason: `${ref.text ?? 'a Notion link'} found in the ${ref.source}, not verified in Notion (fork PRs do not get the NOTION_TOKEN secret)`, ref }
        : { status: 'no-ref', reason: `no ticket ID (${settings.idPrefix.toUpperCase()}-123) in the PR title, branch name or description (fork PR: not checked in Notion)` };
    }
    return { status: 'skipped', reason: skip };
  }
  if (!token) {
    throw new NotionError('config', [
      'NOTION_TOKEN is not set, so the ticket cannot be read.',
      'Fix: create a Notion internal integration (notion.so/profile/integrations), share the ticket database with it, save its secret as a repository or organization secret named NOTION_TOKEN,',
      'and pass it to the workflow: `secrets: { notion_token: ${{ secrets.NOTION_TOKEN }} }` (or `secrets: inherit`).',
    ].join(' '));
  }
  const databaseId = process.env.NOTION_DATABASE_ID ?? '';
  return lookupTicket({ client: notionClient({ token }), databaseId, pr, settings });
}

async function runCheck() {
  const outDir = process.env.OUTPUT_DIR;
  if (!outDir) fail('OUTPUT_DIR is not set');
  const required = boolEnv('NOTION_REQUIRE_TICKET');
  const postComment = boolEnv('POST_COMMENT');
  const settings = settingsFromEnv();
  const pr = prFromEvent(readEvent());
  let details;
  try {
    details = resolveDetails(process.env.NOTION_TICKET_DETAILS ?? '', pr?.visibility);
  } catch (e) {
    return fail(e.message);
  }

  let result;
  let configError = null;
  try {
    result = await resolve({ settings, pr });
  } catch (e) {
    if (!(e instanceof NotionError)) throw e;
    if (e.kind === 'config') configError = e.message;
    result = { status: 'error', reason: e.kind === 'config' ? `setup problem: ${e.message}` : `Notion could not be reached: ${e.message}` };
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'ticket-result.json'), JSON.stringify(publicResult(result, { required }), null, 2));
  const aiReview = boolEnv('AI_REVIEW');
  const markdown = renderTicketComment(result, { details, required, sha: process.env.HEAD_SHA, pr, aiReview });
  writeFileSync(join(outDir, 'ticket-comment.md'), markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown.replace(MARKER, '').trim()}\n`);
  // A comment only for a real PR that was checked: never for push or nightly
  // runs, and not for a skipped PR (an exempt bot, or a fork that gets no
  // token to comment with).
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `comment=${postComment && Boolean(pr) && result.status !== 'skipped'}\n`);

  // Exit code: a setup problem always fails (it will not fix itself). A
  // missing ticket and a Notion outage fail only when a ticket is required;
  // otherwise the check is advisory and they are warnings.
  if (configError) fail(`Notion ticket: ${configError}`);
  if (result.status === 'found') { console.log(`Ticket ${result.id} found (${result.criteriaTotal} acceptance criteria).`); return; }
  if (result.status === 'skipped') { console.log(`::notice::Notion ticket check skipped: ${result.reason}`); return; }
  if (required) fail(`Notion ticket: ${result.reason}`);
  console.log(`::warning::Notion ticket: ${result.reason}`);
}

async function runFetch() {
  const file = process.env.TICKET_FILE;
  if (!file) fail('TICKET_FILE is not set');
  mkdirSync(dirname(file), { recursive: true });
  let result;
  try {
    const settings = settingsFromEnv();
    const pr = prFromEvent(readEvent());
    const details = resolveDetails(process.env.NOTION_TICKET_DETAILS ?? '', pr?.visibility);
    result = { ...(await resolve({ settings, pr })), details };
  } catch (e) {
    if (!(e instanceof NotionError)) throw e;
    // Advisory: the review still runs, it just says the ticket is missing.
    result = { status: 'error', reason: e.message, details: 'link' };
  }
  if (result.status !== 'found') console.log(`::warning::AI review: no ticket to compare against (${result.status}): ${result.reason}`);
  writeFileSync(file, JSON.stringify(result, null, 2));
}

async function runPost(file) {
  if (!file || !existsSync(file)) fail(`markdown file '${file ?? ''}' not found`);
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = process.env.PR_NUMBER;
  const token = process.env.GITHUB_TOKEN;
  if (!repo || !/^\d+$/.test(prNumber ?? '') || !token) fail('post needs GITHUB_REPOSITORY, PR_NUMBER (digits) and GITHUB_TOKEN');
  try {
    // mergeAuthorTicks: a refresh keeps the boxes the author ticked.
    const r = await upsertComment(readFileSync(file, 'utf8'), { marker: MARKER, repo, prNumber, token, apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com', merge: mergeAuthorTicks });
    console.log(`PR comment ${r.action} (id ${r.id}).`);
  } catch (e) {
    // The same text is in the job summary, so this is a warning.
    console.log(`::warning::could not post the ticket comment: ${e.message}. It is in the job summary. Does the calling job grant pull-requests: write? (PRs from forks get a read-only token.)`);
  }
}

async function main() {
  const [, , mode, arg] = process.argv;
  if (mode === 'check') await runCheck();
  else if (mode === 'fetch') await runFetch();
  else if (mode === 'post') await runPost(arg);
  else fail('usage: node notion-ticket.mjs check | fetch | post <markdown-file>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => fail(`unexpected error: ${e.message}`));
}
