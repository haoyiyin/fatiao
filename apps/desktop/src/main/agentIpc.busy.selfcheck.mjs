#!/usr/bin/env node
/**
 * agentIpc.busy.selfcheck.mjs — H28a main side: busy semantics + Stop-hold.
 *
 * Run: node --import tsx apps/desktop/src/main/agentIpc.busy.selfcheck.mjs
 *
 * Loads the REAL agentIpc.ts with the electron-stub import pattern of
 * `agentIpc.schema.selfcheck.mjs` (same STUBS map, same extension-less `.ts`
 * resolve rule, same `@fatiao/shared` → source override).
 *
 * ONE deliberate deviation, forced by the runner environment: this Node pairing
 * (node v22.22.0 + tsx 4.23.13) crashes with ERR_INVALID_RETURN_PROPERTY_VALUE
 * as soon as a MAIN-THREAD `load` hook is registered, because `nextLoad()` for a
 * `.ts` file then returns without `source` (tsx transforms on an off-thread
 * loader). The schema selfcheck's `virtual://stub/` scheme needs that `load`
 * hook, so it cannot run here at all. Stubs are therefore delivered as real
 * temp `.mjs` files resolved from the `resolve` hook — byte-identical sources,
 * same specifier keys, same result: `electron` and friends never execute.
 * Verified against a file this lane does not own (see lane report).
 *
 * Locks:
 *   1. `computeSessionBusy` matrix — a post-Stop HELD host FIFO is NOT busy;
 *      live run / mid-drain / un-held queue ARE busy (H28a: a held queue read
 *      as busy pinned the sidebar `running` row + composer Stop forever).
 *   2. `agent:subscribe` reports busy THROUGH computeSessionBusy (the old
 *      re-inlined formula must not come back).
 *   3. `tryDrainQueue` re-checks the Stop hold INSIDE every loop iteration, so
 *      a Stop mid-drain keeps the REMAINING FIFO held
 *      (AGENTS.md KEEP 「Stop 保留队列：不发，等下次发送」).
 *   4. `submitGoal`'s enqueue branch stays free of a dead `skipDrain.has()` term
 *      (`skipDrain.delete` is its first statement) and the pinned
 *      `executeGoal(...)` direct-call line stays VERBATIM.
 *
 * Falsification hooks:
 *   FATIAO_BUSY_MODULE   — absolute path to the module to import (mutant copy)
 *   FATIAO_AGENTIPC_SRC  — absolute path to the source to grep (mutant copy)
 */
import { registerHooks } from 'node:module'
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href
// Default = the real module under test. A mutant copy must sit in THIS
// directory so agentIpc.ts's relative imports keep resolving.
const MODULE_URL = process.env['FATIAO_BUSY_MODULE']
  ? pathToFileURL(resolve(process.env['FATIAO_BUSY_MODULE'])).href
  : new URL('./agentIpc.ts', import.meta.url).href
const SRC_PATH = process.env['FATIAO_AGENTIPC_SRC']
  ? resolve(process.env['FATIAO_AGENTIPC_SRC'])
  : resolve(__dirname, 'agentIpc.ts')

// ── electron-stub map: copied verbatim from agentIpc.schema.selfcheck.mjs ──
const STUBS = {
  electron: 'export const ipcMain = {}; export const dialog = {}; export const BrowserWindow = class BrowserWindow {};',
  './agent/modelAuth': `export const hasConfiguredPiAuth = () => false;
export const providerHasPiAuth = () => Promise.resolve(false);
export const resolveAutoModelOverride = () => undefined;
export const listRunnableChatOptions = () => Promise.resolve([]);`,
  './settings/store': 'export const getMainSettings = () => ({}); export const setMainSettings = () => {};',
  './agent/askUserUi': 'export const answerAskUser = () => {}; export const beginAskUserRunContext = () => {}; export const endAskUserRunContext = () => {}; export const setAskUserWindowGetter = () => {}; export const getCurrentAskUserSessionId = () => undefined;',
}

const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-agentipc-stub-'))
const STUB_URLS = {}
for (const [key, source] of Object.entries(STUBS)) {
  const file = join(stubDir, key.replace(/[^a-zA-Z0-9]+/g, '_') + '.mjs')
  writeFileSync(file, source)
  STUB_URLS[key] = pathToFileURL(file).href
}
const SETTINGS_STORE_URL = STUB_URLS['./settings/store']

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUB_URLS, specifier)) {
      return { url: STUB_URLS[specifier], shortCircuit: true }
    }
    if (specifier === './settings/store.ts') {
      return { url: SETTINGS_STORE_URL, shortCircuit: true }
    }
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
    }
    if (specifier === '../settings/store') {
      return { url: SETTINGS_STORE_URL, shortCircuit: true }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      (context.parentURL?.includes('/apps/desktop/') ||
        context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { computeSessionBusy } = await import(MODULE_URL)

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`PASS  ${name}`)
  } catch (e) {
    failures++
    console.log(`FAIL  ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

const T = true
const F = false

// ── 1. computeSessionBusy matrix ────────────────────────────────────────────
check('computeSessionBusy is exported from agentIpc.ts', () => {
  assert(typeof computeSessionBusy === 'function', 'not a function (missing export?)')
})

const matrix = [
  ['running → busy', { isRunning: T, draining: F, queueLength: 0, skipDrainHeld: F }, T],
  ['queueLength>0 && skipDrainHeld → NOT busy (Stop holds the FIFO)', { isRunning: F, draining: F, queueLength: 2, skipDrainHeld: T }, F],
  ['queueLength>0 && !skipDrainHeld → busy', { isRunning: F, draining: F, queueLength: 1, skipDrainHeld: F }, T],
  ['draining → busy', { isRunning: F, draining: T, queueLength: 0, skipDrainHeld: F }, T],
  ['idle → NOT busy', { isRunning: F, draining: F, queueLength: 0, skipDrainHeld: F }, F],
  ['running + held queue → busy (a live run outranks the hold)', { isRunning: T, draining: F, queueLength: 3, skipDrainHeld: T }, T],
  ['draining + held queue → busy (mid-drain outranks the hold)', { isRunning: F, draining: T, queueLength: 3, skipDrainHeld: T }, T],
  ['held + empty queue → NOT busy', { isRunning: F, draining: F, queueLength: 0, skipDrainHeld: T }, F],
  ['held queue of 1 → NOT busy (the H28a stuck-Stop shape)', { isRunning: F, draining: F, queueLength: 1, skipDrainHeld: T }, F],
]
for (const [name, input, expected] of matrix) {
  check(`computeSessionBusy: ${name}`, () => {
    assert(typeof computeSessionBusy === 'function', 'computeSessionBusy missing')
    const got = computeSessionBusy(input)
    assert(got === expected, `expected ${expected}, got ${got}`)
  })
}

check('computeSessionBusy: pure (does not mutate its input)', () => {
  const v = { isRunning: F, draining: F, queueLength: 4, skipDrainHeld: T }
  const snap = JSON.stringify(v)
  computeSessionBusy(v)
  assert(JSON.stringify(v) === snap, 'input object mutated')
})

// ── 2. subscribe wiring ─────────────────────────────────────────────────────
const src = readFileSync(SRC_PATH, 'utf8')

check('agent:subscribe computes busy THROUGH computeSessionBusy with all four inputs', () => {
  const start = src.indexOf("ipcMain.handle('agent:subscribe'")
  assert(start >= 0, 'agent:subscribe handler not found')
  const block = src.slice(start, start + 4200)
  assert(/busy:\s*computeSessionBusy\(\{/.test(block), 'subscribe does not call computeSessionBusy')
  assert(/isRunning:\s*runRegistry\.isRunning\(sessionId\)/.test(block), 'isRunning input not wired')
  assert(/draining:\s*drainingSessions\.has\(sessionId\)/.test(block), 'draining input not wired')
  assert(/queueLength:\s*runRegistry\.queueLength\(sessionId\)/.test(block), 'queueLength input not wired')
  assert(/skipDrainHeld:\s*skipDrain\.has\(sessionId\)/.test(block), 'skipDrainHeld input not wired')
  assert(!/busy:\s*\n?\s*runRegistry\.isRunning\(sessionId\)\s*\|\|/.test(block), 'old inlined busy formula still in subscribe')
})

check('subscribe comment states a post-Stop held queue is NOT busy', () => {
  assert(/held queue \(skipDrain\) is NOT busy/.test(src), 'comment not updated')
})

// ── 3. Stop-hold re-check inside the drain loop ─────────────────────────────
check('tryDrainQueue re-checks skipDrain at the TOP of each loop iteration', () => {
  const td = src.indexOf('async function tryDrainQueue')
  assert(td >= 0, 'tryDrainQueue not found')
  const bodyEnd = src.indexOf('async function submitGoal', td)
  assert(bodyEnd > td, 'tryDrainQueue body not found')
  const body = src.slice(td, bodyEnd)
  const whileIdx = body.indexOf('while (!runRegistry.isRunning(sessionId))')
  assert(whileIdx >= 0, 'drain while-loop not found')
  const peekIdx = body.indexOf('runRegistry.peekQueue(sessionId)', whileIdx)
  assert(peekIdx > whileIdx, 'peekQueue not found after the loop head')
  const loopHead = body.slice(whileIdx, peekIdx)
  assert(/if \(skipDrain\.has\(sessionId\)\) return/.test(loopHead), 'no skipDrain.has(sessionId) re-check inside the loop')
  assert(/async function tryDrainQueue[\s\S]{0,140}?if \(skipDrain\.has\(sessionId\)\) return/.test(body), 'entry guard missing')
})

check('the in-loop hold re-check sits before dequeue/executeGoal (nothing drains after Stop)', () => {
  const td = src.indexOf('async function tryDrainQueue')
  const body = src.slice(td, src.indexOf('async function submitGoal', td))
  const guardIdx = body.indexOf('if (skipDrain.has(sessionId)) return', body.indexOf('while (!runRegistry.isRunning'))
  const execIdx = body.indexOf('await executeGoal(sessionId, item.goal', 0)
  assert(guardIdx > 0 && execIdx > guardIdx, 're-check is not ahead of the drain executeGoal call')
})

// ── 4. untouched branches + pinned line ─────────────────────────────────────
check('submitGoal enqueue branch has NO dead skipDrain.has() term', () => {
  const sg = src.indexOf('async function submitGoal')
  assert(sg >= 0, 'submitGoal not found')
  const body = src.slice(sg, src.indexOf('\n  setAgentGoalRunner', sg))
  const enqIdx = body.indexOf('const enqueueAwait')
  assert(enqIdx > 0, 'enqueueAwait helper not found')
  const enqBlock = body.slice(enqIdx, enqIdx + 900)
  assert(!enqBlock.includes('skipDrain.has(sessionId)'), 'dead skipDrain.has() term added to the enqueue branch')
})

check('skipDrain.delete(sessionId) is still submitGoal FIRST statement', () => {
  const sg = src.indexOf('async function submitGoal')
  assert(sg >= 0, 'submitGoal not found')
  // Scan the signature out with balanced parens: its params contain `{`
  // (permissionMode default), so a naive `[^{]*{` grabs the wrong brace.
  const open = src.indexOf('(', sg)
  assert(open > 0, 'submitGoal param list not found')
  let depth = 0
  let close = -1
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) {
        close = i
        break
      }
    }
  }
  assert(close > open, 'submitGoal param list not closed')
  // The return-type annotation `Promise<{ ok: boolean; ... }>` also contains `{`,
  // so the BODY brace is the LAST `{` before the first statement, not the first
  // one after the parameter list.
  const delIdx = src.indexOf('skipDrain.delete(sessionId)', close)
  assert(delIdx > close, 'skipDrain.delete not found after the signature')
  // The #249 guard sits between the body brace and the skip, and its `return {`
  // would win a plain lastIndexOf; anchor on the guard's first line instead.
  const anchor = src.indexOf('const runBotId =', delIdx - 2000) > close ? src.indexOf('const runBotId =', close) : delIdx
  const brace = src.lastIndexOf('{', anchor)
  assert(brace > close, 'submitGoal body brace not found')
  // #249 runs first on purpose (a bot mid-cascade must refuse before anything is
  // queued), so only that guard + the `runBotId` derivation may precede the skip.
  const stray = src
    .slice(brace + 1, delIdx)
    .split('\n')
    .map((l) => l.trim())
    .filter((t) => {
      if (!t || t.startsWith('//')) return false
      if (t.startsWith('const runBotId =')) return false
      if (['try {', '} catch (err) {', '}'].includes(t)) return false
      if (t.startsWith('assertBotAcceptingRuns(')) return false
      if (t.startsWith('if (err instanceof BotDeletingError)')) return false
      if (t.startsWith('return { ok: false')) return false
      if (t === 'throw err') return false
      return true
    })
  assert(stray.length === 0, `something runs before skipDrain.delete: ${JSON.stringify(stray)}`)
})

check('pinned executeGoal(...) direct call line is VERBATIM', () => {
  assert(
    src.includes('executeGoal(sessionId, goalStr, steps, modelOverride, permissionMode, editLastUser, attachments, skillPaths, release, callerSlug, attended, hiddenUserTurn, runBotId, mentions, allowSilentReply)'),
    'pinned executeGoal(...) call line changed',
  )
})

check('cancel still marks skipDrain + terminal cancelled keeps the hold (no regression)', () => {
  assert(src.includes('const skipDrain = new Set<string>()'), 'skipDrain set missing')
  assert(src.includes('skipDrain.add(sessionId)'), 'cancel/Stop no longer marks skipDrain')
  const cancelledAdds = (src.match(/if \(kind === 'cancelled'\) skipDrain\.add\(sessionId\)/g) || []).length
  assert(cancelledAdds >= 3, `expected >=3 cancelled→skipDrain.add sites, got ${cancelledAdds}`)
})

console.log(failures === 0 ? '\nPASSED' : `\n${failures} failed`)
if (failures) process.exit(1)
