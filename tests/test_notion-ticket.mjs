#!/usr/bin/env node
// tests/test_notion-ticket.mjs
//
// Unit tests for scripts/notion-ticket.mjs. No network: the Notion API is a
// fake fetch. Run directly:
//   node tests/test_notion-ticket.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MARKER,
  NotionError,
  normalizeId,
  idPattern,
  notionLinkPageId,
  findTicketRef,
  prFromEvent,
  resolveDetails,
  notionClient,
  readSchema,
  propertyText,
  fetchBlocks,
  extractCriteria,
  pageText,
  safeUrl,
  lookupTicket,
  publicResult,
  renderTicketComment,
  AUTHOR_CHECKLIST,
  CHANGE_TYPES,
  changeTypes,
  mergeAuthorTicks,
} from '../scripts/notion-ticket.mjs';
import { upsertComment } from '../scripts/check-results.mjs';

let failures = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });

const SCRIPT = fileURLToPath(new URL('../scripts/notion-ticket.mjs', import.meta.url));

// --- fixtures ---

const DB = '0123456789abcdef0123456789abcdef';
const DB_UUID = '01234567-89ab-cdef-0123-456789abcdef';
const PAGE = 'fedcba9876543210fedcba9876543210';
const PAGE_UUID = 'fedcba98-7654-3210-fedc-ba9876543210';

const rt = (text) => [{ plain_text: text }];
const block = (type, text, extra = {}) => ({ id: `b-${Math.random()}`, type, has_children: false, [type]: { rich_text: rt(text), ...extra } });

const DATABASE = {
  object: 'database',
  properties: {
    Name: { type: 'title', title: {} },
    ID: { type: 'unique_id', unique_id: { prefix: 'TASK' } },
    Status: { type: 'status', status: {} },
  },
};

const PAGE_OBJ = {
  object: 'page',
  id: PAGE_UUID,
  url: `https://www.notion.so/Login-fix-${PAGE}`,
  parent: { type: 'database_id', database_id: DB_UUID },
  archived: false,
  properties: {
    Name: { type: 'title', title: rt('Fix login on Safari') },
    ID: { type: 'unique_id', unique_id: { prefix: 'TASK', number: 142 } },
    Status: { type: 'status', status: { name: 'In progress' } },
  },
};

const BLOCKS = [
  block('paragraph', 'Users on Safari cannot log in.'),
  block('heading_2', 'Acceptance criteria'),
  block('to_do', 'Login works on Safari 17', { checked: true }),
  block('bulleted_list_item', 'Error message shown on bad password'),
  block('heading_2', 'Notes'),
  block('to_do', 'Ask design about the copy', { checked: false }),
];

// fakeNotion(routes) -> fetchImpl. routes: {'GET /databases/<id>': body | (req) => [status, body]}
function fakeNotion(routes, calls = []) {
  return async (url, init) => {
    const path = url.replace('https://api.notion.com/v1', '');
    const key = `${init.method} ${path.split('?')[0]}`;
    calls.push({ key, path, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
    const route = routes[key];
    if (!route) return { ok: false, status: 404, headers: new Map(), text: async () => JSON.stringify({ object: 'error', code: 'object_not_found', message: `no route ${key}` }) };
    const [status, body] = typeof route === 'function' ? route({ path, body: init.body ? JSON.parse(init.body) : null }) : [200, route];
    return { ok: status < 400, status, headers: new Map(), text: async () => JSON.stringify(body) };
  };
}

const standardRoutes = (over = {}) => ({
  [`GET /databases/${DB_UUID}`]: DATABASE,
  [`POST /databases/${DB_UUID}/query`]: ({ body }) => [200, { results: body.filter.unique_id.equals === 142 ? [PAGE_OBJ] : [] }],
  [`GET /pages/${PAGE_UUID}`]: PAGE_OBJ,
  [`GET /blocks/${PAGE_UUID}/children`]: { results: BLOCKS, has_more: false },
  ...over,
});

const SETTINGS = { idProperty: '', idPrefix: '', statusProperty: '', criteriaHeading: 'Acceptance criteria', maxCriteria: 20, maxBytes: 16384 };
const noSleep = async () => {};
const client = (routes, calls) => notionClient({ token: 'secret_tok', fetchImpl: fakeNotion(routes, calls), sleep: noSleep });

// --- references in the PR ---

test('normalizeId: accepts 32 hex with or without dashes, rejects anything else', () => {
  assert.equal(normalizeId(DB), DB_UUID);
  assert.equal(normalizeId(DB_UUID.toUpperCase()), DB_UUID);
  assert.equal(normalizeId('xyz'), null);
  assert.equal(normalizeId(`${DB}0`), null);
});

test('idPattern: matches PREFIX-n and PREFIX_n in any case, not inside a longer word or number', () => {
  const re = idPattern('TASK');
  assert.equal('[TASK-142] Fix'.match(re)[1], '142');
  assert.equal('feature/task_7-login'.match(re)[1], '7');
  assert.equal('MULTITASK-5'.match(re), null);
  assert.equal('TASK-1234x'.match(re)[1], '1234');
  assert.equal('TASK-12345678901'.match(re), null);
});

test('notionLinkPageId: path tail, dashed form, ?p= peek links; non-Notion hosts ignored', () => {
  assert.equal(notionLinkPageId(`see https://www.notion.so/acme/Login-fix-${PAGE}`), PAGE_UUID);
  assert.equal(notionLinkPageId(`https://acme.notion.site/${PAGE_UUID}?pvs=4`), PAGE_UUID);
  assert.equal(notionLinkPageId(`https://www.notion.so/acme/${DB}?v=1111&p=${PAGE}&pm=s`), PAGE_UUID);
  assert.equal(notionLinkPageId(`https://evil.example/notion.so/${PAGE}`), null);
  assert.equal(notionLinkPageId('no links here'), null);
});

test('findTicketRef: title beats branch beats a Notion link beats an ID in the description', () => {
  const link = `https://www.notion.so/x-${PAGE}`;
  assert.deepEqual(findTicketRef({ title: 'TASK-1 a', branch: 'task-2', body: `${link} TASK-3` }, 'TASK'), { kind: 'id', number: 1, text: 'TASK-1', source: 'PR title' });
  assert.equal(findTicketRef({ title: 'Fix', branch: 'feat/task-2-x', body: link }, 'TASK').source, 'branch name');
  assert.equal(findTicketRef({ title: 'Fix', branch: 'main', body: `${link} TASK-3` }, 'TASK').kind, 'page');
  assert.equal(findTicketRef({ title: 'Fix', branch: 'main', body: 'Closes task-3' }, 'TASK').text, 'TASK-3');
  assert.equal(findTicketRef({ title: 'Fix', branch: 'main', body: '' }, 'TASK'), null);
});

test('findTicketRef: with no prefix only a Notion link can name the ticket', () => {
  assert.equal(findTicketRef({ title: 'TASK-1', branch: '', body: '' }, ''), null);
  assert.equal(findTicketRef({ title: '', branch: '', body: `https://www.notion.so/${PAGE}` }, '').pageId, PAGE_UUID);
});

test('prFromEvent: fields, fork detection, visibility; null for a non-PR event', () => {
  const ev = {
    pull_request: { title: 't', body: null, number: 5, user: { login: 'me' }, head: { ref: 'b', repo: { full_name: 'o/r' } }, base: { repo: { full_name: 'o/r' } } },
    repository: { visibility: 'internal' },
  };
  assert.deepEqual(prFromEvent(ev), { title: 't', branch: 'b', body: '', number: 5, author: 'me', isFork: false, visibility: 'internal' });
  assert.equal(prFromEvent({ ...ev, pull_request: { ...ev.pull_request, head: { ref: 'b', repo: { full_name: 'x/r' } } } }).isFork, true);
  assert.equal(prFromEvent({ ...ev, pull_request: { ...ev.pull_request, head: { ref: 'b', repo: null } } }).isFork, true);
  assert.equal(prFromEvent({ ...ev, repository: { private: false } }).visibility, 'public');
  assert.equal(prFromEvent({ ref: 'refs/heads/main' }), null);
});

test('resolveDetails: auto hides content on public repos only; bad values are errors', () => {
  assert.equal(resolveDetails('auto', 'public'), 'link');
  assert.equal(resolveDetails('auto', 'private'), 'full');
  assert.equal(resolveDetails('auto', 'internal'), 'full');
  assert.equal(resolveDetails('full', 'public'), 'full');
  assert.throws(() => resolveDetails('all', 'private'), /notion_ticket_details must be one of/);
});

// --- Notion API ---

test('notionClient: sends the token and the pinned API version', async () => {
  const calls = [];
  await client(standardRoutes(), calls).request('GET', `/databases/${DB_UUID}`);
  assert.equal(calls[0].headers.authorization, 'Bearer secret_tok');
  assert.equal(calls[0].headers['notion-version'], '2022-06-28');
});

test('notionClient: retries 429 and 5xx, then gives up as transient; 4xx is config; token never in the message', async () => {
  let n = 0;
  const flaky = client({ 'GET /users/me': () => { n += 1; return n < 3 ? [429, { code: 'rate_limited', message: 'slow down' }] : [200, { ok: 1 }]; } });
  assert.deepEqual(await flaky.request('GET', '/users/me'), { ok: 1 });
  const down = client({ 'GET /users/me': () => [503, { code: 'service_unavailable', message: 'down secret_tok' }] });
  await assert.rejects(down.request('GET', '/users/me'), (e) => e instanceof NotionError && e.kind === 'transient' && !e.message.includes('secret_tok'));
  const bad = client({ 'GET /users/me': () => [400, { code: 'validation_error', message: 'nope' }] });
  await assert.rejects(bad.request('GET', '/users/me'), (e) => e.kind === 'config' && e.status === 400);
});

test('readSchema: finds the single Unique ID and Status properties; named ones are checked', () => {
  assert.deepEqual(readSchema(DATABASE), { idProperty: 'ID', prefix: 'TASK', statusProperty: 'Status' });
  assert.throws(() => readSchema(DATABASE, { idProperty: 'Ticket' }), /no property named 'Ticket'/);
  assert.throws(() => readSchema(DATABASE, { idProperty: 'Name' }), /of type 'title', not 'unique_id'/);
  const two = { properties: { ...DATABASE.properties, Other: { type: 'unique_id', unique_id: { prefix: 'BUG' } } } };
  assert.throws(() => readSchema(two), /2 Unique ID properties \(ID, Other\); set notion_id_property/);
  assert.equal(readSchema(two, { idProperty: 'Other' }).prefix, 'BUG');
  assert.deepEqual(readSchema({ properties: { Name: { type: 'title' } } }), { idProperty: null, prefix: '', statusProperty: null });
});

test('propertyText: title, status, unique_id; unknown types are empty', () => {
  assert.equal(propertyText(PAGE_OBJ.properties.Name), 'Fix login on Safari');
  assert.equal(propertyText(PAGE_OBJ.properties.Status), 'In progress');
  assert.equal(propertyText(PAGE_OBJ.properties.ID), 'TASK-142');
  assert.equal(propertyText({ type: 'formula', formula: {} }), '');
});

test('fetchBlocks: pages through results, recurses into children, skips sub-pages, caps the count', async () => {
  const parent = { ...block('toggle', 'More'), id: 'T', has_children: true };
  const sub = { id: 'S', type: 'child_page', has_children: true, child_page: { title: 'Sub' } };
  const routes = {
    'GET /blocks/P/children': ({ path }) => (path.includes('start_cursor')
      ? [200, { results: [sub], has_more: false }]
      : [200, { results: [block('paragraph', 'one'), parent], has_more: true, next_cursor: 'c2' }]),
    'GET /blocks/T/children': { results: [block('to_do', 'inner')], has_more: false },
  };
  const { lines, truncated } = await fetchBlocks(client(routes), 'P');
  assert.deepEqual(lines.map((l) => [l.type, l.text, l.depth]), [['paragraph', 'one', 0], ['toggle', 'More', 0], ['to_do', 'inner', 1], ['child_page', 'Sub', 0]]);
  assert.equal(truncated, false);
  const capped = await fetchBlocks(client(routes), 'P', { maxBlocks: 2 });
  assert.equal(capped.lines.length, 2);
  assert.equal(capped.truncated, true);
});

// --- criteria and text ---

const L = (type, text, depth = 0, extra = {}) => ({ type, text, depth, level: /^heading_(\d)$/.exec(type) ? Number(type.slice(-1)) : null, checked: type === 'to_do' ? Boolean(extra.checked) : null });

test('extractCriteria: list items under the heading, to the next same-level heading', () => {
  const lines = [
    L('paragraph', 'intro'), L('heading_2', 'Acceptance Criteria'),
    L('to_do', 'A', 0, { checked: true }), L('bulleted_list_item', 'B'), L('bulleted_list_item', 'B.1', 1),
    L('heading_3', 'Edge cases'), L('numbered_list_item', 'C'),
    L('heading_2', 'Notes'), L('to_do', 'not a criterion'),
  ];
  const r = extractCriteria(lines, { heading: 'acceptance criteria', max: 20 });
  assert.equal(r.source, 'heading');
  assert.deepEqual(r.criteria, [{ text: 'A', checked: true }, { text: 'B', checked: null }, { text: 'C', checked: null }]);
});

test('extractCriteria: a toggle heading\'s children count; the cap keeps the total', () => {
  const lines = [L('heading_1', 'Acceptance criteria'), L('to_do', 'A', 1), L('to_do', 'B', 1), L('to_do', 'C', 1)];
  const r = extractCriteria(lines, { heading: 'Acceptance criteria', max: 2 });
  assert.deepEqual(r.criteria.map((c) => c.text), ['A', 'B']);
  assert.equal(r.total, 3);
});

test('extractCriteria: no heading falls back to every to-do; nothing at all is "none"', () => {
  assert.equal(extractCriteria([L('to_do', 'x'), L('paragraph', 'y')], { heading: 'Acceptance criteria' }).source, 'todo');
  assert.deepEqual(extractCriteria([L('paragraph', 'y')], { heading: 'Acceptance criteria' }), { criteria: [], total: 0, source: 'none' });
  // A heading with no list under it also falls back.
  assert.equal(extractCriteria([L('heading_2', 'Acceptance criteria'), L('paragraph', 'tbd'), L('heading_2', 'Notes'), L('to_do', 'x')]).source, 'todo');
});

test('pageText: markdown-ish lines, cut at the byte limit on a line boundary', () => {
  const lines = [L('heading_2', 'Goal'), L('to_do', 'done', 0, { checked: true }), L('bulleted_list_item', 'sub', 1), L('quote', 'q')];
  assert.equal(pageText(lines, 1000).text, '## Goal\n- [x] done\n  - sub\n> q');
  const cut = pageText(lines, 12);
  assert.equal(cut.truncated, true);
  assert.match(cut.text, /^## Goal\n\[… ticket text cut here/);
});

test('safeUrl: only Notion page URLs survive', () => {
  assert.equal(safeUrl(PAGE_OBJ.url), PAGE_OBJ.url);
  assert.equal(safeUrl(`https://acme.notion.site/x-${PAGE}?pvs=4`), `https://acme.notion.site/x-${PAGE}?pvs=4`);
  assert.equal(safeUrl('https://evil.example/x'), null);
  assert.equal(safeUrl('javascript:alert(1)'), null);
  assert.equal(safeUrl('https://www.notion.so/x)[y](https://evil'), null);
});

// --- lookupTicket ---

const PR = (over = {}) => ({ title: '[TASK-142] Fix login', branch: 'fix/login', body: '', ...over });

test('lookupTicket: finds the ticket by the ID in the title, with criteria, status and text', async () => {
  const calls = [];
  const r = await lookupTicket({ client: client(standardRoutes(), calls), databaseId: DB, pr: PR(), settings: SETTINGS });
  assert.equal(r.status, 'found');
  assert.equal(r.id, 'TASK-142');
  assert.equal(r.title, 'Fix login on Safari');
  assert.equal(r.ticketStatus, 'In progress');
  assert.equal(r.url, PAGE_OBJ.url);
  assert.deepEqual(r.criteria, [{ text: 'Login works on Safari 17', checked: true }, { text: 'Error message shown on bad password', checked: null }]);
  assert.match(r.text, /## Acceptance criteria/);
  assert.deepEqual(calls.find((c) => c.key.startsWith('POST')).body.filter, { property: 'ID', unique_id: { equals: 142 } });
});

test('lookupTicket: a Notion link in the description works and must belong to the database', async () => {
  const pr = PR({ title: 'Fix', body: `Ticket: https://www.notion.so/acme/Fix-${PAGE}` });
  assert.equal((await lookupTicket({ client: client(standardRoutes()), databaseId: DB, pr, settings: SETTINGS })).status, 'found');
  const elsewhere = standardRoutes({ [`GET /pages/${PAGE_UUID}`]: { ...PAGE_OBJ, parent: { type: 'page_id', page_id: 'x' } } });
  const r = await lookupTicket({ client: client(elsewhere), databaseId: DB, pr, settings: SETTINGS });
  assert.equal(r.status, 'not-found');
  assert.match(r.reason, /not a page of the ticket database/);
});

test('lookupTicket: no reference, unknown ID and archived ticket are results, not errors', async () => {
  const none = await lookupTicket({ client: client(standardRoutes()), databaseId: DB, pr: PR({ title: 'Fix' }), settings: SETTINGS });
  assert.equal(none.status, 'no-ref');
  assert.match(none.reason, /TASK-123/);
  const unknown = await lookupTicket({ client: client(standardRoutes()), databaseId: DB, pr: PR({ title: 'TASK-9' }), settings: SETTINGS });
  assert.equal(unknown.status, 'not-found');
  assert.match(unknown.reason, /TASK-9 \(from the PR title\) is not in the ticket database/);
  const archived = standardRoutes({ [`POST /databases/${DB_UUID}/query`]: { results: [{ ...PAGE_OBJ, archived: true }] } });
  assert.equal((await lookupTicket({ client: client(archived), databaseId: DB, pr: PR(), settings: SETTINGS })).status, 'not-found');
});

test('lookupTicket: setup problems are config errors with a fix', async () => {
  await assert.rejects(lookupTicket({ client: client(standardRoutes()), databaseId: 'nope', pr: PR(), settings: SETTINGS }), /not a Notion database ID/);
  const unshared = { [`GET /databases/${DB_UUID}`]: () => [404, { code: 'object_not_found', message: 'x' }] };
  await assert.rejects(lookupTicket({ client: client(unshared), databaseId: DB, pr: PR(), settings: SETTINGS }), (e) => e.kind === 'config' && /Connections → add the integration/.test(e.message));
  const badToken = { [`GET /databases/${DB_UUID}`]: () => [401, { code: 'unauthorized', message: 'x' }] };
  await assert.rejects(lookupTicket({ client: client(badToken), databaseId: DB, pr: PR(), settings: SETTINGS }), /token was rejected/);
});

test('lookupTicket: notion_id_prefix overrides the database prefix', async () => {
  const r = await lookupTicket({ client: client(standardRoutes()), databaseId: DB, pr: PR({ title: 'PROJ-142 x' }), settings: { ...SETTINGS, idPrefix: 'PROJ' } });
  assert.equal(r.status, 'found');
});

test('publicResult: keeps only ID, URL, status and counts', () => {
  const p = publicResult({ status: 'found', reason: '', id: 'TASK-1', url: 'u', title: 'secret plan', criteria: [{ text: 'x' }], criteriaTotal: 1, text: 'body' }, { required: true });
  assert.deepEqual(p, { status: 'found', reason: '', id: 'TASK-1', url: 'u', criteriaTotal: 1, required: true });
});

// --- comment ---

const FOUND = {
  status: 'found', id: 'TASK-142', url: PAGE_OBJ.url, title: 'Fix [login] <b>', ticketStatus: 'In progress',
  criteria: [{ text: 'Works on Safari', checked: true }, { text: 'Shows @team an error', checked: null }], criteriaTotal: 3, text: '',
};

test('renderTicketComment: the PR-template sections, criteria escaped', () => {
  const md = renderTicketComment(FOUND, { details: 'full', sha: 'abcdef123' });
  assert.ok(md.startsWith(MARKER));
  const headings = md.split('\n').filter((l) => l.startsWith('## '));
  assert.deepEqual(headings, ['## Description', '## Type of Change', '## How Has This Been Tested?', '## Acceptance criteria (3)', '## Checklist']);
  assert.match(md, /Fixes \[TASK-142 — Fix login &lt;b&gt;\]\(https:\/\/www\.notion\.so\/[^)]*\) · Notion status: In progress/);
  assert.match(md, /- \[x\] Works on Safari/);
  assert.match(md, /- \[ \] Shows @​team an error/);
  assert.match(md, /…and 1 more in the ticket/);
  for (const item of AUTHOR_CHECKLIST) assert.ok(md.includes(`- [ ] ${item}`), item);
  for (const label of Object.values(CHANGE_TYPES)) assert.ok(md.includes(`- [ ] ${label}`), label);
  assert.match(md, /AI review is off/);
  assert.match(md, /commit `abcdef1`/);
});

test('renderTicketComment: link mode shows no title, status or criteria', () => {
  const md = renderTicketComment(FOUND, { details: 'link' });
  assert.match(md, /Fixes \[TASK-142\]\(/);
  assert.doesNotMatch(md, /Safari|Fix login|In progress/);
  assert.match(md, /## Acceptance criteria \(3\)[\s\S]*repository is public/);
});

test('renderTicketComment: missing ticket says how to fix, and whether it blocks', () => {
  const r = { status: 'no-ref', reason: 'no ticket found in the PR: add TASK-123' };
  const md = renderTicketComment(r, { details: 'full', required: true });
  assert.match(md, /❌ \*\*No linked ticket:\*\* no ticket found[\s\S]*check fails until/);
  assert.match(md, /## Checklist/);
  assert.doesNotMatch(md, /## Acceptance criteria/);
  assert.doesNotMatch(renderTicketComment(r, { details: 'full', required: false }), /fails until/);
});

test('renderTicketComment: AI review pending, then filled in', () => {
  const pending = renderTicketComment(FOUND, { details: 'full', aiReview: true });
  assert.match(pending, /The AI review fills in a summary of the changes once it has run/);
  assert.match(pending, /The AI review fills in the tests/);
  const ai = { summary: 'Adds <b>slugify</b>.', tests: [{ file: 'tests/test_x.py', name: 'lowercases' }], types: ['feature'] };
  const done = renderTicketComment(FOUND, { details: 'full', aiReview: true, ai, testsPassed: true });
  assert.match(done, /## Description\n\nAdds &lt;b&gt;slugify&lt;\/b&gt;\./);
  assert.match(done, /- \[x\] `tests\/test_x\.py` — lowercases/);
  assert.match(done, /- \[x\] New feature/);
  assert.match(done, /Ticked from the AI review \(a suggestion\)/);
  // A Type decided by the AI is not left to the author.
  assert.doesNotMatch(done.split('## How Has')[0].split('## Type of Change')[1], /author-ticks/);
  assert.match(renderTicketComment(FOUND, { details: 'full', aiReview: true, ai, testsPassed: false }), /- \[ \] `tests\/test_x\.py`/);
  assert.match(renderTicketComment(FOUND, { details: 'full', aiReview: true, ai: { ...ai, tests: [] } }), /found no added or changed tests/);
  assert.match(renderTicketComment(FOUND, { details: 'full', aiReview: true, aiNote: 'no AI summary (docs only)' }), /_Not filled in: no AI summary \(docs only\)\._/);
});

test('changeTypes: PR title prefix first, then the ticket type', () => {
  assert.deepEqual(changeTypes({ title: 'feat: add x' }), { types: ['feature'], source: 'the PR title (`feat:`)' });
  assert.deepEqual(changeTypes({ title: '[TASK-1] fix(api)!: y' }).types, ['bug', 'breaking']);
  assert.deepEqual(changeTypes({ title: 'refactor: z', body: 'BREAKING CHANGE: gone' }).types, ['docs', 'breaking']);
  assert.deepEqual(changeTypes({ title: 'chore: deps' }, 'Bug').types, ['bug']);
  assert.match(changeTypes({ title: 'Add x' }, 'Story').source, /ticket's type \(Story\)/);
  assert.deepEqual(changeTypes({ title: 'Add x' }, ''), { types: [], source: '' });
  assert.deepEqual(changeTypes(null, 'Something else'), { types: [], source: '' });
  const md = renderTicketComment({ ...FOUND, ticketType: 'Bug' }, { details: 'full', pr: { title: 'feat: x' }, ai: { summary: '', tests: [], types: ['docs'] } });
  assert.match(md, /- \[ \] Bug fix[\s\S]*- \[x\] New feature[\s\S]*- \[ \] Documentation/);
});

test('mergeAuthorTicks: keeps the author\'s ticks in author sections only', () => {
  const fresh = renderTicketComment(FOUND, { details: 'full' });
  const ticked = fresh
    .replace(`- [ ] ${AUTHOR_CHECKLIST[1]}`, `- [x] ${AUTHOR_CHECKLIST[1]}`)
    .replace(`- [ ] ${CHANGE_TYPES.bug}`, `- [X] ${CHANGE_TYPES.bug}`)
    .replace('- [ ] Shows @​team an error', '- [x] Shows @​team an error');
  const merged = mergeAuthorTicks(ticked, fresh);
  assert.ok(merged.includes(`- [x] ${AUTHOR_CHECKLIST[1]}`));
  assert.ok(merged.includes(`- [x] ${CHANGE_TYPES.bug}`));
  assert.ok(merged.includes(`- [ ] ${AUTHOR_CHECKLIST[0]}`));
  // Criteria ticks are Notion's, so a refresh resets them.
  assert.match(merged, /- \[ \] Shows @​team an error/);
  // Once the Type comes from the PR title, the bot decides it.
  const typed = renderTicketComment(FOUND, { details: 'full', pr: { title: 'feat: x' } });
  assert.ok(mergeAuthorTicks(ticked, typed).includes(`- [ ] ${CHANGE_TYPES.bug}`));
  assert.equal(mergeAuthorTicks('', fresh), fresh);
});

test('upsertComment: merge combines the existing body with the new one', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const body = init.method === 'GET' ? [{ id: 9, body: `${MARKER}\nold`, user: { login: 'github-actions[bot]' } }] : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const r = await upsertComment(`${MARKER}\nnew`, { marker: MARKER, repo: 'o/r', prNumber: '1', token: 't', fetchImpl, merge: (a, b) => `${a}|${b}` });
  assert.equal(r.action, 'updated');
  assert.equal(JSON.parse(calls[1].init.body).body, `${MARKER}\nold|${MARKER}\nnew`);
});

test('lookupTicket: reads the ticket type when the property exists', async () => {
  const db = { ...DATABASE, properties: { ...DATABASE.properties, Type: { type: 'select', select: {} } } };
  const page = { ...PAGE_OBJ, properties: { ...PAGE_OBJ.properties, Type: { type: 'select', select: { name: 'Bug' } } } };
  const routes = { ...standardRoutes(), [`GET /databases/${DB_UUID}`]: () => [200, db], [`POST /databases/${DB_UUID}/query`]: () => [200, { results: [page] }] };
  assert.equal((await lookupTicket({ client: client(routes), databaseId: DB, pr: PR(), settings: { ...SETTINGS, typeProperty: 'Type' } })).ticketType, 'Bug');
  assert.equal((await lookupTicket({ client: client(standardRoutes()), databaseId: DB, pr: PR(), settings: { ...SETTINGS, typeProperty: 'Type' } })).ticketType, '');
});

// --- CLI ---

function runCli(mode, { event, env = {}, routes } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'notion-'));
  const eventPath = join(dir, 'event.json');
  writeFileSync(eventPath, JSON.stringify(event ?? {}));
  const summary = join(dir, 'summary.md');
  const output = join(dir, 'output.txt');
  writeFileSync(summary, '');
  writeFileSync(output, '');
  // The Notion API is faked by preloading a module that replaces fetch.
  const preload = join(dir, 'fake.mjs');
  writeFileSync(preload, `
    const routes = ${JSON.stringify(routes ?? {})};
    globalThis.fetch = async (url, init) => {
      const key = init.method + ' ' + url.replace('https://api.notion.com/v1', '').split('?')[0];
      const r = routes[key];
      const [status, body] = r ?? [404, { code: 'object_not_found', message: 'no route ' + key }];
      return { ok: status < 400, status, headers: new Map(), text: async () => JSON.stringify(body) };
    };`);
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, SCRIPT, mode], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_EVENT_PATH: eventPath, GITHUB_EVENT_NAME: event?.pull_request ? 'pull_request' : 'push',
      GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, OUTPUT_DIR: join(dir, 'out'), TICKET_FILE: join(dir, 'ticket', 'ticket.json'),
      NOTION_DATABASE_ID: DB, NOTION_TICKET_DETAILS: 'auto', NOTION_REQUIRE_TICKET: 'false', POST_COMMENT: 'true',
      NOTION_MAX_CRITERIA: '20', NOTION_MAX_TICKET_KB: '16', NOTION_EXEMPT_AUTHORS: 'dependabot[bot]', NOTION_CRITERIA_HEADING: 'Acceptance criteria',
      NOTION_TOKEN: 'secret_tok', HEAD_SHA: 'abc1234', AI_REVIEW: 'false',
      ...env,
    },
  });
  const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
  return {
    ...r, dir,
    result: read(join(dir, 'out', 'ticket-result.json')),
    comment: read(join(dir, 'out', 'ticket-comment.md')),
    ticket: read(join(dir, 'ticket', 'ticket.json')),
    output: read(output),
    summary: read(summary),
  };
}

const prEvent = (over = {}) => ({
  pull_request: {
    title: '[TASK-142] Fix login', body: '', number: 7, user: { login: 'dev' },
    head: { ref: 'fix/login', repo: { full_name: 'o/r' } }, base: { repo: { full_name: 'o/r' } }, ...over,
  },
  repository: { visibility: 'private' },
});
const cliRoutes = {
  [`GET /databases/${DB_UUID}`]: [200, DATABASE],
  [`POST /databases/${DB_UUID}/query`]: [200, { results: [PAGE_OBJ] }],
  [`GET /blocks/${PAGE_UUID}/children`]: [200, { results: BLOCKS, has_more: false }],
};

test('CLI check: found ticket passes, writes the public result, comment and summary', () => {
  const r = runCli('check', { event: prEvent(), routes: cliRoutes });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.result), { status: 'found', reason: '', id: 'TASK-142', url: PAGE_OBJ.url, criteriaTotal: 2, required: false });
  assert.match(r.comment, /Login works on Safari 17/);
  assert.match(r.summary, /Fixes \[TASK-142 — Fix login on Safari\]/);
  assert.match(r.summary, /## Checklist/);
  assert.match(r.output, /comment=true/);
});

test('CLI check: a missing ticket warns, or fails when required', () => {
  const ev = prEvent({ title: 'Fix login' });
  const warn = runCli('check', { event: ev, routes: cliRoutes });
  assert.equal(warn.status, 0);
  assert.match(warn.stdout, /::warning::Notion ticket: no ticket found/);
  const req = runCli('check', { event: ev, routes: cliRoutes, env: { NOTION_REQUIRE_TICKET: 'true' } });
  assert.equal(req.status, 1);
  assert.match(req.stderr, /::error::Notion ticket: no ticket found/);
  assert.equal(JSON.parse(req.result).status, 'no-ref');
  assert.match(req.comment, /❌ \*\*No linked ticket/);
});

test('CLI check: a setup problem always fails, even when not required', () => {
  const r = runCli('check', { event: prEvent(), routes: { [`GET /databases/${DB_UUID}`]: [401, { code: 'unauthorized', message: 'bad' }] } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /token was rejected/);
  assert.equal(JSON.parse(r.result).status, 'error');
});

test('CLI check: no token on a same-repo PR is a setup error naming the secret', () => {
  const r = runCli('check', { event: prEvent(), routes: cliRoutes, env: { NOTION_TOKEN: '' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /NOTION_TOKEN is not set/);
});

test('CLI check: a Notion outage is a warning unless required', () => {
  const routes = { [`GET /databases/${DB_UUID}`]: [503, { code: 'service_unavailable', message: 'down' }] };
  // Three attempts with 1s and 2s back-off: slow but bounded.
  const r = runCli('check', { event: prEvent(), routes });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /::warning::Notion ticket: Notion could not be reached/);
});

test('CLI check: push events, exempt authors and token-less fork PRs are skipped', () => {
  const push = runCli('check', { event: { ref: 'refs/heads/main' }, routes: cliRoutes, env: { NOTION_REQUIRE_TICKET: 'true' } });
  assert.equal(push.status, 0);
  assert.match(push.stdout, /::notice::.*not a pull request/);
  assert.match(push.output, /comment=false/);
  const bot = runCli('check', { event: prEvent({ title: 'Bump x', user: { login: 'dependabot[bot]' } }), routes: cliRoutes, env: { NOTION_REQUIRE_TICKET: 'true' } });
  assert.equal(bot.status, 0);
  const fork = prEvent({ head: { ref: 'x', repo: { full_name: 'other/r' } } });
  const f = runCli('check', { event: fork, routes: cliRoutes, env: { NOTION_TOKEN: '', NOTION_REQUIRE_TICKET: 'true' } });
  assert.equal(f.status, 0);
  assert.equal(JSON.parse(f.result).status, 'skipped');
  // Skipped PRs get no template comment.
  assert.match(bot.output, /comment=false/);
});

test('CLI check: a fork PR with a known prefix still needs an ID in the title', () => {
  const fork = (title) => prEvent({ title, head: { ref: 'x', repo: { full_name: 'other/r' } } });
  const env = { NOTION_TOKEN: '', NOTION_REQUIRE_TICKET: 'true', NOTION_ID_PREFIX: 'TASK' };
  const ok = runCli('check', { event: fork('TASK-5 x'), routes: {}, env });
  assert.equal(ok.status, 0);
  assert.match(JSON.parse(ok.result).reason, /TASK-5 found in the PR title, not verified/);
  assert.equal(runCli('check', { event: fork('x'), routes: {}, env }).status, 1);
});

test('CLI check: public repos get the link-only comment', () => {
  const ev = { ...prEvent(), repository: { visibility: 'public' } };
  const r = runCli('check', { event: ev, routes: cliRoutes });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.comment, /Safari/);
});

test('CLI fetch: writes the full ticket; a failure is a warning and still writes the file', () => {
  const ok = runCli('fetch', { event: prEvent(), routes: cliRoutes });
  assert.equal(ok.status, 0, ok.stderr);
  const t = JSON.parse(ok.ticket);
  assert.equal(t.status, 'found');
  assert.equal(t.details, 'full');
  assert.equal(t.criteria.length, 2);
  const bad = runCli('fetch', { event: prEvent(), routes: { [`GET /databases/${DB_UUID}`]: [401, { code: 'unauthorized', message: 'x' }] } });
  assert.equal(bad.status, 0);
  assert.equal(JSON.parse(bad.ticket).status, 'error');
  assert.match(bad.stdout, /::warning::AI review: no ticket/);
});

test('CLI: bad settings are hard errors', () => {
  assert.match(runCli('check', { event: prEvent(), routes: cliRoutes, env: { NOTION_TICKET_DETAILS: 'some' } }).stderr, /notion_ticket_details must be one of/);
  assert.match(runCli('check', { event: prEvent(), routes: cliRoutes, env: { NOTION_ID_PREFIX: 'TA SK' } }).stderr, /NOTION_ID_PREFIX must be/);
  assert.match(runCli('check', { event: prEvent(), routes: cliRoutes, env: { NOTION_MAX_CRITERIA: '0' } }).stderr, /NOTION_MAX_CRITERIA must be an integer/);
});

for (const { name, fn } of queue) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL: ${name}`);
    console.log(`  ${err.message}`);
  }
}

if (failures > 0) {
  console.log(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log(`\nAll ${queue.length} tests passed`);
