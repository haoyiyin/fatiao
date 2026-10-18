#!/usr/bin/env node
/**
 * sessionRenamePersistence selfcheck (QA15 mac A3-1) — plain node.
 * Run (CWD apps/desktop): node src/main/session/sessionRenamePersistence.selfcheck.mjs
 *
 * The FAIL that started this: rename in the sidebar updated the label and
 * appended a `k:'title'` ui-event, but `sessions/index.json` kept the
 * first-message title, so the next boot's adopt path restored the old name.
 *
 * This drives the REAL store end to end: create → rename → drop the in-memory
 * cache (simulating a relaunch) → re-read the index from disk. A mutation that
 * keeps the title in memory only goes red here.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const store = await import('./store.ts')

let failed = 0
function check(name, cond, extra) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${extra !== undefined ? ` — ${extra}` : ''}`)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-rename-persist-'))
try {
  store.setSessionsDataRoot(dataRoot)

  // ── 1. a real session, titled from its first message ──
  const id = 'sess-rename-e2e'
  store.ensureSessionDir(id, '第一条用户消息决定的历史标题')
  const born = store.getSessionEntry(id)
  check('setup: session exists with the first-message title', typeof born?.title === 'string' && born.title.length > 0, JSON.stringify(born?.title))

  // ── 2. the rename the sidebar now performs ──
  const renamed = store.setSessionTitle(id, 'QA15-RENAMED')
  check('rename reports changed', renamed.changed === true, JSON.stringify(renamed))
  check('rename is visible immediately', store.getSessionEntry(id)?.title === 'QA15-RENAMED')

  // ── 3. THE ACTUAL BUG: does it survive a relaunch? ──
  // loadIndex() reads index.json on every call (no in-memory cache), so this
  // read is the same one the next boot performs.
  const afterReload = store.getSessionEntry(id)
  check(
    'title survives a relaunch (index.json on disk, not just memory)',
    afterReload?.title === 'QA15-RENAMED',
    JSON.stringify({ onDisk: afterReload?.title }),
  )

  // ── 4. and the raw file agrees, so nothing is re-deriving it from the transcript ──
  const index = JSON.parse(readFileSync(join(dataRoot, 'sessions', 'index.json'), 'utf8'))
  const row = (index.items ?? []).find((it) => it.sessionId === id)
  check('sessions/index.json row carries the new title', row?.title === 'QA15-RENAMED', JSON.stringify(row?.title))

  // ── 5. the adopt listing (what boot feeds the sidebar) sees it too ──
  const listed = store.listIndexEntries().find((it) => it.sessionId === id)
  check('listIndexEntries (the boot adopt path) returns the renamed title', listed?.title === 'QA15-RENAMED', JSON.stringify(listed?.title))

  // ── 6. a second rename also lands (no one-shot latch) ──
  store.setSessionTitle(id, 'QA15-RENAMED-2')
  check('a second rename persists as well', store.getSessionEntry(id)?.title === 'QA15-RENAMED-2')
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(
  failed === 0
    ? 'OK  sessionRenamePersistence.selfcheck: all assertions passed'
    : `ERR  sessionRenamePersistence.selfcheck: ${failed} assertion(s) failed`,
)
process.exit(failed === 0 ? 0 : 1)
