#!/usr/bin/env node
/**
 * titleCapConsistency.selfcheck.mjs — §5 (P3): ONE title cap for the row and the index.
 *
 * RUN: node apps/desktop/scripts/titleCapConsistency.selfcheck.mjs
 *   PLAIN node, no tsx, no Electron, no network. Auto-collected by
 *   scripts/run-selfchecks.mjs (every apps/desktop/scripts/*.selfcheck.mjs is picked up).
 *
 * WHY THIS EXISTS
 *   A session title is written from FOUR places and read by ONE:
 *     - `sessionTitleFrom` / `setSessionTitle` in main/session/store.ts  → sessions/index.json
 *     - the auto-title of a fresh session + the remote-run auto-title    → renderer row (useAgentBridge.ts)
 *     - the inline rename                                                → renderer row (layout/sessionRename.ts)
 *     - the reload projection                                            → renderer row (state/SessionContext.tsx)
 *   Three of those four capped at 60; the row path capped at 24. So the index kept a
 *   60-char title the sidebar could never show, and the SAME session was labelled with
 *   two different strings depending on whether the row came from the live store (24) or
 *   from the rehydrated index (60). The sidebar already ellipsizes visually
 *   (`<Text ellipsis>` + `.ft-session-title`), so the numeric cap bought nothing.
 *
 * WHAT IT LOCKS (each one FAILs the gate)
 *   1. The host cap is read OUT OF `sessionTitleFrom` itself and is the single
 *      source of truth for this file (today: 60). No numeric cap left → fail.
 *   2. No 24-char display cap survives on a title path: useAgentBridge.ts is swept
 *      whole, the other title writers on their title lines (so a sibling lane's
 *      unrelated `.slice(0, 24)` cannot redden this gate).
 *   3. Every title cap on every writer equals the host cap — the renderer constant,
 *      `setSessionTitle`, `MAX_RENAME_TITLE` and the reload projection. Move one →
 *      the others fail.
 *   4. FUNCTIONAL equality: the two title functions are EXTRACTED FROM SOURCE and
 *      EVALUATED side by side over a sample battery; the row text and the index
 *      title must be byte-identical for the same input. A drifted cap OR a drifted
 *      normalization fails.
 *   5. Every `session/rename` dispatch in useAgentBridge.ts derives its title from
 *      that one helper — no inline literal `.slice(...)` reintroduced at a call site.
 *   6. The sidebar row still renders `{resolveSessionTitle(s.title, locale)}` under a
 *      CSS ellipsis: `resolveSessionTitle` returns any non-empty title verbatim (only
 *      an empty title falls back to `nav.newSession`), so the truncation is a style
 *      concern, a JS slice in the row or resolver is check 2's regression, and a lost
 *      `ellipsis` prop is the reason the row would now wrap.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *   It does not touch main/session/store.ts (the host keeps its 60-char cap; that value
 *   is the source of truth this gate reads) and it never asserts the OLD 24-char shape.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const F = {
  store: join(DESKTOP, 'src/main/session/store.ts'),
  hook: join(DESKTOP, 'src/renderer/src/hooks/useAgentBridge.ts'),
  rename: join(DESKTOP, 'src/renderer/src/layout/sessionRename.ts'),
  context: join(DESKTOP, 'src/renderer/src/state/SessionContext.tsx'),
  sidebar: join(DESKTOP, 'src/renderer/src/layout/LeftSidebar.tsx'),
};

const read = (p) => {
  try {
    return readFileSync(p, 'utf-8');
  } catch (e) {
    fail(`cannot read ${p}: ${e.message}`);
    return '';
  }
};

const failures = [];
const notes = [];
function fail(msg) {
  failures.push(msg);
}
function ok(msg) {
  notes.push(msg);
}

/** Relative path for messages (keeps the report readable on win paths). */
const rel = (p) => p.replace(/\\/g, '/').split('/apps/desktop/')[1] ?? p;

const CAP_RE = /\.slice\(\s*0\s*,\s*(\d+)\s*\)/;

/** Pull one top-level `function name(...) { ... }` (or `export function`) out of a file
 *  by brace matching, so we eval the SHIPPED body instead of a paraphrase of it. */
function extractFunction(src, name) {
  const start = src.search(new RegExp(`function\\s+${name}\\s*\\(`));
  if (start < 0) return null;
  const open = src.indexOf('{', start);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

/** Build a callable out of an extracted TS function: strip the header's type
 *  annotations (params + return type), keep the body verbatim, and pre-declare any
 *  module constants the body references (they are read from the same source file). */
function evalFunction(src, name, extraDecls = '') {
  const text = extractFunction(src, name);
  if (!text) return null;
  const headerEnd = text.indexOf('{');
  const header = text.slice(0, headerEnd);
  const body = text.slice(headerEnd + 1, text.lastIndexOf('}'));
  const params = header
    .replace(/^[^{]*?\(/, '')
    .replace(/\)\s*:?[^)]*$/, '')
    .split(',')
    .map((p) => p.split(':')[0].trim())
    .filter(Boolean);
  try {
    // eslint-disable-next-line no-new-func
    const fn = new Function(...params, `${extraDecls}${body}`);
    return { fn, text };
  } catch (e) {
    fail(`could not eval extracted ${name}(): ${e.message}`);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. The host cap is the source of truth: read it out of sessionTitleFrom itself.
// ─────────────────────────────────────────────────────────────────────────────
const storeSrc = read(F.store);
const storeTitleFrom = evalFunction(storeSrc, 'sessionTitleFrom');
if (!storeTitleFrom) {
  fail(`main/session/store.ts no longer defines sessionTitleFrom() — the index-title source moved; update this gate deliberately, not silently.`);
}
const storeCapHit = storeTitleFrom?.text.match(CAP_RE);
const HOST_CAP = storeCapHit ? Number(storeCapHit[1]) : NaN;
if (!Number.isInteger(HOST_CAP)) {
  fail('sessionTitleFrom() has no `.slice(0, N)` cap — the index title is uncapped, so nothing pins the row to a shared value.');
} else {
  ok(`host cap (main/session/store.ts sessionTitleFrom) = ${HOST_CAP}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. No 24-char display cap left on a title path.
//    Scoped to title lines in the four title writers (so an unrelated
//    `.slice(0, 24)` elsewhere in LeftSidebar cannot redden this gate), plus an
//    unconditional sweep of useAgentBridge.ts — the file that owned the bug.
// ─────────────────────────────────────────────────────────────────────────────
const TITLE_24 = /\.slice\(\s*0\s*,\s*24\s*\)/;
const isTitleLine = (line) => /title|rowTitle|rename/i.test(line);
for (const p of [F.hook, F.rename, F.context, F.sidebar, F.store]) {
  read(p)
    .split('\n')
    .forEach((line, i) => {
      if (!TITLE_24.test(line)) return;
      // useAgentBridge.ts is scanned whole; the shared files only on title lines.
      if (p !== F.hook && !isTitleLine(line)) return;
      fail(`stale 24-char display cap at ${rel(p)}:${i + 1} — ${line.trim()}`);
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Every title cap on every writer equals the host cap.
// ─────────────────────────────────────────────────────────────────────────────
const hookSrc = read(F.hook);
const renameSrc = read(F.rename);
const contextSrc = read(F.context);

const caps = [];
// 3a. the renderer's shared row-title constant (useAgentBridge.ts)
const hookConst = hookSrc.match(/const\s+(MAX_SESSION_TITLE[A-Z_]*)\s*=\s*(\d+)/);
if (!hookConst) fail('useAgentBridge.ts no longer declares a named MAX_SESSION_TITLE constant — the row title cap is a literal again.');
else caps.push({ where: `useAgentBridge.ts ${hookConst[1]}`, cap: Number(hookConst[2]) });

// 3b. setSessionTitle (host write side of a rename)
const setSessionTitle = extractFunction(storeSrc, 'setSessionTitle');
if (!setSessionTitle) fail('main/session/store.ts no longer defines setSessionTitle().');
else {
  const m = setSessionTitle.match(CAP_RE);
  if (!m) fail('setSessionTitle() no longer caps the title — a rename could write an uncapped index title.');
  else caps.push({ where: 'main/session/store.ts setSessionTitle', cap: Number(m[1]) });
}

// 3c. the inline-rename cap (layout/sessionRename.ts)
const renameConst = renameSrc.match(/export const MAX_RENAME_TITLE\s*=\s*(\d+)/);
if (!renameConst) fail('layout/sessionRename.ts no longer exports MAX_RENAME_TITLE.');
else caps.push({ where: 'layout/sessionRename.ts MAX_RENAME_TITLE', cap: Number(renameConst[1]) });

// 3d. the reload projection cap (state/SessionContext.tsx)
const projection = contextSrc.match(/title:\s*p\.title\.trim\(\)\.slice\(\s*0\s*,\s*(\d+)\s*\)/);
if (!projection) fail('SessionContext.tsx projection no longer caps p.title — row/index divergence is back on reload.');
else caps.push({ where: 'state/SessionContext.tsx projectSessionView', cap: Number(projection[1]) });

for (const c of caps) {
  if (c.cap !== HOST_CAP) fail(`${c.where} = ${c.cap} but the host index cap = ${HOST_CAP}: two different title lengths for one session.`);
  else ok(`${c.where} = ${c.cap} (matches the host)`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. FUNCTIONAL: row title and index title are the SAME STRING for the same input.
//    Both functions are extracted from source and evaluated here.
// ─────────────────────────────────────────────────────────────────────────────
const rowImpl = evalFunction(hookSrc, 'sessionRowTitle', hookConst ? `${hookConst[0]};` : '');
if (!rowImpl) {
  fail('useAgentBridge.ts no longer defines sessionRowTitle() — the row title and the index title are built by different code again.');
} else if (storeTitleFrom) {
  const norm = (v) => (v === undefined || v === null ? '' : String(v));
  const longCjk = '写一篇 600 字的作文，题目是《城市里的清晨》，要求分段、有细节描写，并且结尾有一句点题。';
  const samples = [
    '',
    '   ',
    'New short title',
    'x'.repeat(HOST_CAP - 1),
    'x'.repeat(HOST_CAP),
    'x'.repeat(HOST_CAP + 1),
    'y'.repeat(400),
    longCjk,
    'line one\nline   two\tline three',
    '  padded   inner   spaces  ',
  ];
  for (const s of samples) {
    const idx = norm(storeTitleFrom.fn(s));
    const row = norm(rowImpl.fn(s));
    if (idx !== row) {
      fail(`title divergence for ${JSON.stringify(s.slice(0, 40))}${s.length > 40 ? '…' : ''}: index would store ${JSON.stringify(idx)} (${idx.length}) but the row shows ${JSON.stringify(row)} (${row.length})`);
    }
    if (row.length > HOST_CAP) fail(`row title is ${row.length} chars, over the host cap ${HOST_CAP}`);
  }
  if (failures.length === 0) ok(`row title === index title for ${samples.length} sample(s), cap ${HOST_CAP}`);
  // The pre-fix shape (a 24-char row) must be provably gone, not just unequal.
  const probe = 'z'.repeat(HOST_CAP);
  if (norm(rowImpl.fn(probe)).length === 24) fail('sessionRowTitle still truncates at 24.');
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Every session/rename dispatch takes its title from that one helper.
// ─────────────────────────────────────────────────────────────────────────────
const dispatches = [...hookSrc.matchAll(/type:\s*'session\/rename'[^\n]*?title:\s*([^,}\n]+)/g)].map((m) => m[1].trim());
if (dispatches.length === 0) fail('no session/rename dispatch found in useAgentBridge.ts — the auto-title path moved; update this gate deliberately.');
for (const d of dispatches) {
  const allowed = d.startsWith('sessionRowTitle(') || d === 'rowTitle';
  if (allowed) continue;
  if (CAP_RE.test(d)) fail(`rename dispatch caps inline (${d}) instead of using sessionRowTitle() — one cap, one place.`);
  else fail(`rename dispatch title expression "${d}" does not derive from sessionRowTitle()/rowTitle.`);
}
if (!/const rowTitle = sessionRowTitle\(/.test(hookSrc)) {
  fail('`const rowTitle = sessionRowTitle(...)` is gone — the send-time auto-title no longer shares the cap.');
}
ok(`${dispatches.length} session/rename dispatch(es) all derive from sessionRowTitle()`);

// ─────────────────────────────────────────────────────────────────────────────
// 6. The row truncates with CSS, not with JS.
// ─────────────────────────────────────────────────────────────────────────────
const sidebarSrc = read(F.sidebar);
if (!/className="ft-session-title"/.test(sidebarSrc)) fail('LeftSidebar no longer renders the row title in .ft-session-title — check 6 lost its anchor.');
if (!/className="ft-session-title"[^>]*>\s*\{resolveSessionTitle\(s\.title, locale\)\}/.test(sidebarSrc)) fail('LeftSidebar row title no longer renders {resolveSessionTitle(s.title, locale)} inside .ft-session-title — something else transforms it in the row.');
const resolverMatch = sidebarSrc.match(/export function resolveSessionTitle\(title: string \| null \| undefined, locale: string\): string \{([\s\S]*?)\n\}/);
if (!resolverMatch) fail('LeftSidebar no longer exports resolveSessionTitle(title, locale) — check 6 lost its resolver.');
else {
  const resolverBody = resolverMatch[1];
  if (!/return raw\.length > 0 \? raw : t\(locale, 'nav\.newSession'\)/.test(resolverBody)) fail('resolveSessionTitle no longer returns a non-empty raw title verbatim (raw.length > 0 ? raw : t(locale, \'nav.newSession\')) — the row would re-truncate or transform persisted titles.');
  if (/\.slice\(|\.substring\(|\.substr\(|\.\.\./.test(resolverBody)) fail('resolveSessionTitle truncates/transforms the raw title (slice/substring/ellipsis) — the row must return it verbatim and truncate via CSS only.');
}
const rowBlock = sidebarSrc.slice(
  Math.max(0, sidebarSrc.indexOf('className="ft-session-title"') - 400),
  sidebarSrc.indexOf('className="ft-session-title"') + 200,
);
if (!/ellipsis/.test(rowBlock)) fail('the row title Text lost its `ellipsis` prop — with the 24-char JS cap deleted, a long title would now wrap/push the row instead of truncating.');

// ─────────────────────────────────────────────────────────────────────────────
console.log('titleCapConsistency — one session title, one cap, row text === index title');
for (const n of notes) console.log(`  note  ${n}`);
if (failures.length === 0) {
  console.log(`titleCapConsistency: PASS — the sidebar row and sessions/index.json derive from the same ${HOST_CAP}-char value; no 24-char display cap remains.`);
  process.exit(0);
}
for (const f of failures) console.log(`  FAIL  ${f}`);
console.log(`titleCapConsistency: FAIL — ${failures.length} problem(s).`);
process.exit(1);
