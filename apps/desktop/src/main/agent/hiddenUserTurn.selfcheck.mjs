#!/usr/bin/env node
/**
 * hiddenUserTurn selfcheck — issue #183 plan v2 (§3.3, lane H2).
 *
 *   node apps/desktop/src/main/agent/hiddenUserTurn.selfcheck.mjs
 *   (also runs under `node --import tsx`; needs `registerHooks` for the .ts import)
 *
 * WHY: a plugin/automation/proactive run must reach the chat as its ASSISTANT
 * output only. One boolean travels `host.call('agentRun')` → `runAgentGoal` →
 * `submitGoal` → the queue → `executeGoal`, where it (a) tags the live
 * `user_message` with `hidden: true` and (b) — DURABLE half — makes `runPiGoal`
 * write ONE ui-event keyed by the pi session ENTRY id, which
 * `session:loadTranscript` puts on the transcript row and the projection joins.
 *
 * v2 REPLACED the v1 text-prefix mechanism (`HIDDEN_TURN_PREFIX_MAX` + `__loc`):
 * pi's context user line has no id, so a prefix match dies as soon as the prompt
 * wording changes and every old bubble came back. Checks ② and ⑩ pin that
 * removal in both directions — the prefix scheme must not return.
 *
 * No electron here: `announceUserTurn` / `runRegistry` / `hiddenTurnStamp` are
 * loaded for real (types only), the pack + IPC wiring is read as SOURCE TEXT.
 *
 * Layered proof, every layer named:
 *   ① packs still pass `hiddenUserTurn: true` on the dispatch call (with a
 *     negative control for the reader, and the composer's own handler still not);
 *   ② the v1 prefix mechanism is GONE from runAgentGoal.ts / agentIpc.ts;
 *   ③ behaviour — announceUserTurn: hidden run ⇒ `hidden === true`; every other
 *     run ⇒ payload byte-identical, no `hidden` key at all;
 *   ④ piSession writes the `__entryId` marker in the message_end(user) branch,
 *     once per run, and imports uiEvents by the path that actually resolves;
 *   ⑤ sessionIpc carries `entryId` onto transcript rows (fail-soft 1:1 mapping);
 *   ⑥ withHiddenTurn — only `user_message` of a registered hidden run is stamped,
 *     input is never mutated, Clear unregisters.
 */
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..', '..')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { announceUserTurn } = await import('./runAgentGoal.ts')
const { runRegistry } = await import('./runRegistry.ts')
const { registerHiddenRun, clearHiddenRun, withHiddenTurn } = await import('./hiddenTurnStamp.ts')

let passed = 0
let failed = 0
function check(cond, label, detail) {
  if (cond) {
    passed++
    console.log(`PASS: ${label}`)
  } else {
    failed++
    console.error(`FAIL: ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const readRaw = (...parts) => readFileSync(join(...parts), 'utf8')

/**
 * Blank out `//…` line comments and `/*…*\/` block comments, keeping string /
 * template literal CONTENT untouched (whoever reads these files may legitimately
 * assert on literal text; comments are prose, literals are data). Not a parser —
 * good enough for the source files this gate reads.
 *
 * WHY this exists: the region around the durable marker DOCUMENTS the ordering
 * with the words `getLeafId()` and `__entryId`. A bare
 * `region.includes('getLeafId()')` was therefore satisfied by the comment, and
 * the parent-side mutation `const entryId = null as string | null` still scored
 * 61/61 green. Every structural assertion below reads comment-free source.
 */
function stripComments(src) {
  let out = ''
  let i = 0
  let quote = null
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (quote) {
      out += c
      if (c === '\\') {
        out += n ?? ''
        i += 2
        continue
      }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      out += c
      i++
      continue
    }
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && n === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

/** Every source read in this gate is comment-free (see `stripComments`). */
const read = (...parts) => stripComments(readRaw(...parts))

// ── ① pack side ─────────────────────────────────────────────────────────────
const automationSrc = read(repoRoot, 'apps', 'desktop', 'resources', 'plugins', 'automation', 'backend.js')
const proactiveSrc = read(repoRoot, 'apps', 'desktop', 'resources', 'plugins', 'proactive', 'backend.js')

/** True when `hiddenUserTurn` sits at a pack's `agentRun` dispatch call site. */
function dispatchPassesHiddenTurn(source) {
  const code = stripComments(source)
  const marks = [...code.matchAll(/(?:hostCall|host\.call)\(\s*'agentRun'/g)]
  if (marks.length === 0) return false
  return marks.some((m) =>
    code.slice(Math.max(0, m.index - 1500), m.index + 800).includes('hiddenUserTurn: true'),
  )
}
check(dispatchPassesHiddenTurn(automationSrc), 'automation pack passes hiddenUserTurn: true on its agentRun dispatch')
check(dispatchPassesHiddenTurn(proactiveSrc), 'proactive pack passes hiddenUserTurn: true on its agentRun dispatch')
// Negative control for the reader above: a source that merely mentions the word
// elsewhere (but not at the call site) must go false.
check(
  dispatchPassesHiddenTurn(automationSrc.replaceAll('hiddenUserTurn: true', 'hiddenUserTurnX: true')) === false,
  'negative control: the dispatch reader rejects a source without the field',
)

// ── ② the v1 prefix mechanism must be gone ─────────────────────────────────
const runAgentGoalSrc = read(here, 'runAgentGoal.ts')
const agentIpcSrc = read(here, '..', 'agentIpc.ts')
const runRegistrySrc = read(here, 'runRegistry.ts')
const piSessionSrc = read(here, 'piSession.ts')
const sessionIpcSrc = read(here, '..', 'sessionIpc.ts')

for (const [label, token] of [
  ['HIDDEN_TURN_PREFIX_MAX', /HIDDEN_TURN_PREFIX_MAX/],
  ['__loc', /__loc/],
  ['appendUiEvent', /appendUiEvent/],
]) {
  check(!token.test(runAgentGoalSrc), `runAgentGoal.ts no longer mentions ${label} (prefix scheme stays dead)`)
}
check(!/HIDDEN_TURN_PREFIX_MAX|__loc/.test(agentIpcSrc), 'agentIpc.ts no longer builds the __loc patch')
check(
  /hiddenUserTurn\?: boolean/.test(runAgentGoalSrc) && /RunAgentGoalOpts\s*=\s*{/.test(runAgentGoalSrc),
  'RunAgentGoalOpts still declares hiddenUserTurn?: boolean',
)
check(
  /hiddenUserTurn\?: boolean/.test(runRegistrySrc) && /export interface QueuedGoal/.test(runRegistrySrc),
  'QueuedGoal still carries hiddenUserTurn?: boolean',
)
check(agentIpcSrc.includes('item.hiddenUserTurn'), 'the drain loop hands the queued item.hiddenUserTurn to executeGoal')
check(
  /announceUserTurn\(\{[\s\S]{0,400}?hiddenUserTurn,/.test(agentIpcSrc),
  'executeGoal routes the initial user_message through announceUserTurn({ hiddenUserTurn })',
)
// The composer's own IPC handler is NOT a hider: `agent:run` must never pass it.
const runHandlerAt = agentIpcSrc.indexOf("ipcMain.handle('agent:run'")
const nextHandlerAt = agentIpcSrc.indexOf('ipcMain.handle(', runHandlerAt + 10)
const runHandlerSrc =
  runHandlerAt === -1 ? '' : agentIpcSrc.slice(runHandlerAt, nextHandlerAt === -1 ? undefined : nextHandlerAt)
check(runHandlerAt !== -1, 'agentIpc still registers the agent:run handler')
check(
  !runHandlerSrc.includes('hiddenUserTurn'),
  "the composer's agent:run handler does not pass hiddenUserTurn (only packs hide a turn)",
)
// QA-1028 #4: the sentinel literal has ONE owner — `@fatiao/shared`'s
// `SILENT_REPLY_MARKER` — and agentIpc must IMPORT it rather than re-declare a
// private copy (the old duplicate is exactly how the live path and the reload
// projection drifted apart). Assert both halves: the shared owner exists, and
// agentIpc has no local `const SILENT_REPLY_MARKER = '...'`.
check(
  /export const SILENT_REPLY_MARKER = 'SILENT'/.test(
    readFileSync(join(repoRoot, 'packages/shared/src/sessionProjection.ts'), 'utf-8'),
  ),
  'the sentinel literal is owned by @fatiao/shared',
)
check(
  !/const SILENT_REPLY_MARKER\s*=\s*'/.test(agentIpcSrc),
  'agentIpc does not re-declare the SILENT marker (it imports the shared one)',
)

// ── ③ announceUserTurn behaviour ───────────────────────────────────────────
function drive(hiddenUserTurn) {
  const events = []
  const event = {
    sessionId: 'main',
    runId: 'main-1',
    kind: 'user_message',
    text: `请整理这份周报：${'细节'.repeat(100)}`,
    ts: 1700000000000,
    turnId: 'main:main-1#1',
    turnSeq: 1,
  }
  const input = { event, emit: (e) => events.push(e) }
  if (hiddenUserTurn !== undefined) input.hiddenUserTurn = hiddenUserTurn
  announceUserTurn(input)
  return events
}

const hiddenEvents = drive(true)
check(hiddenEvents.length === 1, 'hidden run emits exactly one user_message', String(hiddenEvents.length))
check(hiddenEvents[0]?.kind === 'user_message', 'the emitted event is a user_message')
check(hiddenEvents[0]?.hidden === true, 'hidden run: user_message carries hidden === true')

const plainEvents = drive(undefined)
check(plainEvents.length === 1 && plainEvents[0]?.kind === 'user_message', 'non-hidden run still emits its user_message')
check(!('hidden' in (plainEvents[0] ?? {})), 'non-hidden run: the event has NO hidden key (not just a falsy one)')
check(
  JSON.stringify(Object.keys(plainEvents[0] ?? {}).sort()) ===
    JSON.stringify(['kind', 'runId', 'sessionId', 'text', 'ts', 'turnId', 'turnSeq'].sort()),
  'non-hidden run: the event key set is exactly the pre-#183 one',
  JSON.stringify(Object.keys(plainEvents[0] ?? {})),
)
const pre = {
  sessionId: 'main',
  runId: 'main-1',
  kind: 'user_message',
  text: `请整理这份周报：${'细节'.repeat(100)}`,
  ts: 1700000000000,
  turnId: 'main:main-1#1',
  turnSeq: 1,
}
// Key-order-insensitive deep compare: same keys, same values, nothing extra.
const canon = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]))
check(
  canon(drive(undefined)[0]) === canon(pre),
  'non-hidden run: the payload is byte-identical to a plain event',
  canon(drive(undefined)[0]),
)
const falseEvents = drive(false)
check(
  !('hidden' in (falseEvents[0] ?? {})),
  'hiddenUserTurn:false is byte-identical to absent (only `true` hides)',
)

// ── ④ piSession durable marker ─────────────────────────────────────────────
/** The message_end region of the subscribe callback (text between two branches). */
function messageEndRegion(source) {
  const start = source.indexOf("if (event.type === 'message_end')")
  if (start === -1) return ''
  const end = source.indexOf("if (event.type === 'auto_retry_start')", start)
  return source.slice(start, end === -1 ? start + 3000 : end)
}
function writesEntryMarker(source) {
  const region = messageEndRegion(source)
  return (
    region.includes('__entryId') &&
    // The ASSIGNMENT, not the bare call: `getLeafId()` also appears in the
    // comment documenting the ordering, and `entryId = null` kept that green.
    region.includes('const entryId = sessionManager.getLeafId()') &&
    region.includes("msg.role === 'user'") &&
    region.includes('queueMicrotask')
  )
}
const piRegion = messageEndRegion(piSessionSrc)
check(piRegion.length > 0, 'piSession still has a message_end branch in its subscribe callback')
check(writesEntryMarker(piSessionSrc), 'piSession stamps the hidden turn with __entryId inside message_end(user)')
check(
  piRegion.includes("if (opts.hiddenUserTurn === true && !hiddenTurnMarked && msg && msg.role === 'user') {"),
  'the stamp only runs for a hiddenUserTurn run (full guard line)',
)
check(
  piRegion.includes("appendUiEvent(sessionId, 'msg', entryId, { __entryId: entryId, hidden: true })"),
  'piSession writes the exact patch: __entryId + hidden: true',
)
check(
  piRegion.includes('if (!entryId) return'),
  'piSession bails out when the entry id is missing',
)
check(
  /!hiddenTurnMarked/.test(piRegion) && /let hiddenTurnMarked = false/.test(piSessionSrc),
  'the stamp is once per run (hiddenTurnMarked guard)',
)
// Negative control: strip the entry-id write from the region and the reader must
// go false — otherwise the check would pass on any message_end branch.
check(
  writesEntryMarker(piSessionSrc.replaceAll('__entryId', 'entryKeyMarker')) === false,
  'negative control: the marker reader rejects a region without __entryId',
)
// A `./session/uiEvents` import from agent/ resolves to agent/session/uiEvents.ts
// (nonexistent) and is swallowed by the fail-soft .catch ⇒ no durable marker ever.
check(
  piSessionSrc.includes("import('../session/uiEvents')") && !piSessionSrc.includes("import('./session/uiEvents')"),
  'the uiEvents import uses the path that resolves from agent/ (../session/uiEvents)',
)
check(
  /hiddenUserTurn\?: boolean/.test(piSessionSrc),
  'runPiGoal accepts hiddenUserTurn?: boolean',
)
check(
  /\.\.\.\(hiddenUserTurn === true \? \{ hiddenUserTurn \} : \{\}\)/.test(agentIpcSrc) &&
    /runPiGoal\(goalStr, \{[\s\S]{0,600}?hiddenUserTurn/.test(agentIpcSrc),
  'agentIpc forwards hiddenUserTurn into the inproc runPiGoal call',
)

// ── ⑤ sessionIpc carries the entry id onto transcript rows ──────────────────
check(/entryId\?: string/.test(sessionIpcSrc), 'TranscriptMessage declares entryId?: string')
check(
  /buildContextEntries[\s\S]{0,600}?sessionEntryToContextMessages/.test(sessionIpcSrc),
  'loadTranscript expands pi context entries to derive the per-row entry id',
)
check(
  /ids\.length === ctx\.messages\.length/.test(sessionIpcSrc),
  'the entry-id mapping is accepted only on a 1:1 length match (fail-soft)',
)
check(/mapAgentMessages\(ctx\.messages, entryIds\)/.test(sessionIpcSrc), 'loadTranscript feeds the ids into mapAgentMessages')
check(
  /entryIds\?: Array<string \| undefined>/.test(sessionIpcSrc) && /\.\.\.withEntry/.test(sessionIpcSrc),
  'mapAgentMessages attaches the id as a conditional spread (no entryId: undefined key)',
)

// ── ⑥ withHiddenTurn (echo stamping) ───────────────────────────────────────
const SID = '__hidden_turn_selfcheck__'
const RID = 'run-1'
const userEcho = { sessionId: SID, runId: RID, kind: 'user_message', text: 'g', ts: 1 }
const otherEcho = { sessionId: SID, runId: RID, kind: 'assistant_text', text: 'a', ts: 2 }

const unregistered = withHiddenTurn({ ...userEcho })
check(unregistered.hidden === undefined, 'an unregistered run is not stamped')
registerHiddenRun(SID, RID)
const stamped = withHiddenTurn(userEcho)
check(stamped.hidden === true, 'a registered hidden run stamps its user_message echo')
check(!('hidden' in userEcho), 'withHiddenTurn does not mutate its input event')
check(withHiddenTurn(otherEcho) === otherEcho, 'non user_message kinds pass through untouched (same reference)')
check(withHiddenTurn({ ...userEcho, runId: 'run-2' }).hidden === undefined, 'another runId of the same session is not stamped')
const already = { ...userEcho, hidden: true }
check(withHiddenTurn(already) === already, 'an already-hidden echo is left alone')
clearHiddenRun(SID, RID)
check(withHiddenTurn({ ...userEcho }).hidden === undefined, 'clearHiddenRun unregisters the run')
// Wiring: exactly the two sinks stamp echoes, and the registration/cleanup are
// paired inside executeGoal (missing one = bubble returns on the echo path).
check(
  (agentIpcSrc.match(/'agent:log', withHiddenTurn\(e\)/g) ?? []).length === 2,
  'both agent:log sinks (resident + sandboxed worker) stamp echoes',
  String((agentIpcSrc.match(/'agent:log', withHiddenTurn\(e\)/g) ?? []).length),
)
check(
  /registerHiddenRun\(sessionId, handle\.runId\)/.test(agentIpcSrc) &&
    /clearHiddenRun\(sessionId, handle\.runId\)/.test(agentIpcSrc),
  'executeGoal registers the hidden run before echoes and clears it in finally',
)

// ── ⑦ queue round-trip ─────────────────────────────────────────────────────
{
  const r = runRegistry.enqueue(SID, {
    goal: 'x',
    hiddenUserTurn: true,
    enqueuedAt: Date.now(),
    resolve: () => {},
    reject: () => {},
  })
  const item = r.ok ? runRegistry.dequeue(SID) : undefined
  check(item?.hiddenUserTurn === true, 'hiddenUserTurn survives enqueue → dequeue')
}

// ── ⑧ sandboxed-worker seat (the DEFAULT product path, agentSandbox: true) ──
// ④ alone only proves the inproc half: with the default settings the run goes
// through runSandboxedWorker, where runPiGoal never executes. The worker must
// report the trigger turn's entry id and workerHost must write the same
// ui-event — otherwise the durable marker is never written in production and
// the bubble returns after a restart (the exact #183 regression shape).
const workerHostSrc = read(here, 'sandbox', 'workerHost.ts')
const agentWorkerSrc = read(here, 'sandbox', 'agentWorker.ts')
const protocolSrc = read(here, 'sandbox', 'protocol.ts')

check(/hiddenUserTurn\?: boolean/.test(workerHostSrc), 'RunSandboxedWorkerOpts declares hiddenUserTurn?: boolean')
// Start-payload site only: the conditional spread is what keeps every other
// frame byte-identical (a bare `hiddenUserTurn,` would always add the key).
check(
  /\.\.\.\(opts\.hiddenUserTurn === true \? \{ hiddenUserTurn: true \} : \{\}\)/.test(workerHostSrc),
  'workerHost adds hiddenUserTurn to the start payload only for a hidden run (conditional spread)',
)
/** True when workerHost has a `hiddenTurn` frame branch that writes the ui-event. */
function hostWritesHiddenTurn(source) {
  return (
    /msg\.type === 'hiddenTurn'/.test(source) &&
    /appendUiEvent\(sessionId, 'msg', msg\.entryId, \{ __entryId: msg\.entryId, hidden: true \}\)/.test(source)
  )
}
check(
  hostWritesHiddenTurn(workerHostSrc),
  'workerHost handles the hiddenTurn frame by writing the __entryId ui-event itself',
)
check(
  hostWritesHiddenTurn(workerHostSrc.replace("{ __entryId: msg.entryId, hidden: true }", '{}')) === false,
  'negative control: the host-frame reader rejects a branch without the __entryId patch',
)
check(
  /if \(msg\.type === 'hiddenTurn'\)[\s\S]{0,900}?if \(!c \|\| c\.settled\) return/.test(workerHostSrc),
  'the hiddenTurn branch sits above the run guard (still honoured after a terminal frame)',
)
check(
  /type: 'hiddenTurn'; entryId: string/.test(protocolSrc),
  'the worker→host protocol declares the hiddenTurn frame',
)
check(
  /hiddenUserTurn\?: boolean/.test(protocolSrc) && /type: 'start'/.test(protocolSrc),
  'the start frame declares hiddenUserTurn?: boolean',
)
// The worker call site — the exact line that was missing the flag.
check(
  /runSandboxedWorker\(goalStr, \{[\s\S]{0,900}?\.\.\.\(hiddenUserTurn === true \? \{ hiddenUserTurn \} : \{\}\)/.test(agentIpcSrc),
  'agentIpc forwards hiddenUserTurn into the sandboxed-worker call',
)
// Worker side: report the id, never write the file. Asserted as FULL statements:
// a bare `send({ type: 'hiddenTurn', entryId })` substring still matches when
// the guard is neutered (`if (false && entryId) send(...)`), which is exactly
// how the parent's mutation #2 slipped through 61/61. The `if (entryId) `
// prefix and the `getLeafId()` assignment are part of the match.
for (const line of [
  "if (start.hiddenUserTurn === true && !hiddenTurnMarked && msg && msg.role === 'user') {",
  'queueMicrotask(() => {',
  'const entryId = sessionManager.getLeafId()',
  "if (entryId) send({ type: 'hiddenTurn', entryId })",
]) {
  check(agentWorkerSrc.includes(line), `agentWorker keeps the full statement: ${line}`)
}
{
  // `hiddenTurnMarked` must be RUN-scoped: the worker session is resident across
  // runs, so a module-level boolean would hide only the first hidden run of the
  // process. Inside runGoal it sits next to the other per-run accumulators.
  const runGoalAt = agentWorkerSrc.indexOf('async function runGoal(')
  const nextTopLevelFn = agentWorkerSrc.indexOf('\nasync function ', runGoalAt + 10)
  const runGoalSrc = agentWorkerSrc.slice(
    runGoalAt,
    nextTopLevelFn === -1 ? undefined : nextTopLevelFn,
  )
  check(runGoalAt !== -1, 'agentWorker still has runGoal()')
  check(/let hiddenTurnMarked = false/.test(runGoalSrc), 'hiddenTurnMarked is declared inside runGoal (run-scoped)')
  check(
    (agentWorkerSrc.match(/let hiddenTurnMarked = false/g) ?? []).length === 1,
    'hiddenTurnMarked is declared exactly once',
    String((agentWorkerSrc.match(/let hiddenTurnMarked = false/g) ?? []).length),
  )
}
// Negative control: a source that reports the id but ALSO carries a second
// ui-events writer must go red — the host owns that file format.
function workerHasNoWriter(source) {
  return !/ui-events\.jsonl/.test(source) && !/appendUiEvent/.test(source)
}
check(workerHasNoWriter(agentWorkerSrc), 'agentWorker carries NO ui-events writer (no appendUiEvent / ui-events.jsonl)')
check(
  workerHasNoWriter(agentWorkerSrc + "\nappendUiEvent(sessionId, 'msg', id, {})\n") === false,
  'negative control: the writer reader rejects a source with appendUiEvent',
)
check(
  /start\.hiddenUserTurn === true && !hiddenTurnMarked/.test(
    agentWorkerSrc.replace('!hiddenTurnMarked &&', ''),
  ) === false,
  'negative control: the once-per-run guard is part of the reader',
)

// ── ⑨ no literal-false dead branch in the files that carry the marker ──────
// `if (false && entryId) send(...)` / `if (false) appendUiEvent(...)` satisfies
// every "the call is still written" assertion while doing nothing. These files
// carry no legitimate literal-false branch, so a cheap targeted guard closes the
// whole class instead of patching one call site at a time.
for (const [label, src] of [
  ['piSession.ts', piSessionSrc],
  ['agentWorker.ts', agentWorkerSrc],
  ['workerHost.ts', workerHostSrc],
  ['agentIpc.ts', agentIpcSrc],
  ['runAgentGoal.ts', runAgentGoalSrc],
  ['sessionIpc.ts', sessionIpcSrc],
]) {
  const dead = /(?:if\s*\(\s*false\b|&&\s*false\b)/.exec(src)
  check(dead === null, `${label} has no literal-false guard around the hidden-turn code`, dead ? dead[0] : undefined)
}
check(
  /if\s*\(\s*false\b/.test(agentWorkerSrc.replace('if (entryId) send(', 'if (false && entryId) send(')),
  'negative control: the dead-branch reader catches `if (false && entryId)`',
)

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
