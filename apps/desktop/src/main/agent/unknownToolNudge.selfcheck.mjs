#!/usr/bin/env node
/**
 * agent/unknownToolNudge selfcheck — run:
 *   node apps/desktop/src/main/agent/unknownToolNudge.selfcheck.mjs
 *
 * Covers defect #3 / issue #149 T1 (the pi-loop half — the `tools:invoke` half is
 * locked by tools/registry.selfcheck.mjs).
 *
 * In the agent loop the model's hallucinated name never reaches registry.ts:
 * pi-agent-core resolves it against the model's own tool array
 * (`dist/agent-loop.js:393-401` prepareToolCall) and answers
 * `Tool <name> not found` before beforeToolCall runs. Three families:
 *
 *  A/B/C  the pure module — pi's sentence parses to the name (and the registry's
 *         own "Unknown tool: …" sentence does NOT, so the two surfaces can't
 *         double-correct one rejection); the nudge names real callable tools,
 *         from the explicit pool AND from the live registry, and stays actionable
 *         without inventing a candidate when nothing is close.
 *  D      NudgeGuard — once per (runId, name), reset by a new runId.
 *  E      the piSession.ts wiring EXECUTED AS SOURCE TEXT: the block is sliced
 *         out of piSession.ts and run against a fake session/appendDiag, so a
 *         reverted wiring line fails here (repo convention: source assertions +
 *         behavior, cf. piSession.contextStuck.selfcheck.mjs).
 *  G      the agentWorker.ts (SANDBOXED WORKER) wiring, executed the same way.
 *         The worker is the DEFAULT product seat — agentIpc.ts resolveRunPath()
 *         returns 'sandboxed-worker' whenever agentSandbox is true and
 *         DEFAULT_SETTINGS.agentSandbox === true — so family E alone would leave
 *         #149 live on a stock install.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { readFileSync, readdirSync } from 'node:fs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  NAMELESS_TOOL_CALL,
  NAMELESS_TOOL_GUARD_KEY,
  parseNamelessToolCall,
  namelessToolNudge,
  parseUnknownToolName,
  unknownToolNudge,
  NudgeGuard,
} = await import('./unknownToolNudge.ts')
const { toolResultText } = await import('./toolResultText.ts')
// The worker branch stamps its tool_end row through this helper; it is
// dependency-free by design, so the fake-emit assertion below compares against
// the REAL classifier instead of a stub.
const { traceCategoryField } = await import('./traceEvents.ts')
const { register, unregister, invokeTool } = await import('../tools/registry.ts')

// Registry ids are dotted product ids; the model may only call the API form
// (dots → underscores). The selfcheck mirrors the module's private mapping so the
// nameless-nudge candidate assertions compare against what is really printable.
const callableNameOf = (registryName) => registryName.replace(/\./g, '_')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── A. pi's sentence, and nothing else ───────────────────────────────────────
check('parse: pi exact string → name', parseUnknownToolName('Tool read_client not found') === 'read_client')
check(
  'parse: pi string + trailing newline → name',
  parseUnknownToolName('Tool read_client not found\n') === 'read_client',
)
check(
  'parse: surrounding whitespace/newlines tolerated',
  parseUnknownToolName('\n\t Tool artifact_import not found  \n') === 'artifact_import',
)
check(
  'parse: name with dots survives verbatim',
  parseUnknownToolName('Tool artifcat.import not found') === 'artifcat.import',
)

// pi wraps every error result as {content:[{type:'text',text}],details}; the wiring
// reads the text through the existing toolResultText seam (piSession.ts already uses
// it for the tool_end emit in the SAME branch), so prove that whole chain.
const PI_RESULT_FRAME = {
  content: [{ type: 'text', text: 'Tool read_client not found' }],
  details: {},
}
check(
  'parse: through toolResultText on pi’s real result shape',
  parseUnknownToolName(toolResultText(PI_RESULT_FRAME)) === 'read_client',
)

// The registry's own not-found surface must NOT parse — one rejection, one corrector.
const registryMessage = (await invokeTool('read_client', {})).message
check('parse: registry "Unknown tool: …" text does not parse', parseUnknownToolName(registryMessage) === null)
check(
  'parse: registry text is genuinely the suggestion surface',
  /^Unknown tool: read_client does not exist\./.test(registryMessage),
)
check('parse: empty text → null', parseUnknownToolName('') === null)
check('parse: nameless pi sentence → null', parseUnknownToolName('Tool  not found') === null)
check('parse: pi sentence + trailing junk → null', parseUnknownToolName('Tool x not found: extra') === null)
check(
  'parse: sentence embedded in a longer result → null',
  parseUnknownToolName('ran step\nTool x not found\nmore output') === null,
)

// ── B. the corrective line ───────────────────────────────────────────────────
const POOL = ['read', 'bash', 'edit', 'write', 'artifact.import', 'file.search', 'browser.read', 'mouse.moveTo']

const readNudge = unknownToolNudge('read_client', POOL)
check('nudge(read_client): names read', /`read`/.test(readNudge))
check('nudge(read_client): says the used name is not a tool', /is not a tool/.test(readNudge))
check('nudge(read_client): says the tools are real, not placeholders', /not placeholders/.test(readNudge))
check('nudge(read_client): echoes the refused name', readNudge.includes('`read_client`'))

const artNudge = unknownToolNudge('artifcat.import', POOL)
check('nudge(artifcat.import): names artifact.import', artNudge.includes('artifact.import'))
check(
  'nudge(artifcat.import): names the callable API form too',
  artNudge.includes('`artifact_import`'),
)
check('nudge(artifcat.import): best match is listed first', artNudge.indexOf('artifact_import') < artNudge.indexOf('edit'))

const noMatch = unknownToolNudge('qqqqqqqqqqqq', POOL)
const quotedInNoMatch = [...noMatch.matchAll(/`[^`]+`/g)].map((m) => m[0])
check('nudge(no close match): non-empty and actionable', noMatch.trim().length > 40 && /is not a tool/.test(noMatch))
check('nudge(no close match): claims no candidate', !/Closest real tools/.test(noMatch))
check(
  'nudge(no close match): quotes only the refused name',
  quotedInNoMatch.length === 1 && quotedInNoMatch[0] === '`qqqqqqqqqqqq`',
)
check('nudge(no close match): tells it to pick from the given tool list', /tool list you were given/.test(noMatch))

// ── C. default candidate pool = the live registry (+ pi builtins) ────────────
const def = (name) => ({
  name,
  description: `desc for ${name}`,
  risk: 'none',
  schema: { safeParse: () => ({ success: true, data: {} }) },
  fn: () => ({ ok: true }),
})
check('default pool: builtin read reachable with an empty registry', /`read`/.test(unknownToolNudge('read_client')))
register(def('artifact.import'))
check(
  'default pool: registered tool name reaches the nudge',
  unknownToolNudge('artifcat.import').includes('artifact.import'),
)
unregister('artifact.import')
check(
  'default pool: unregistered tool stops being offered',
  !unknownToolNudge('artifcat.import').includes('artifact.import'),
)

// ── D. NudgeGuard ────────────────────────────────────────────────────────────
const guard = new NudgeGuard()
check('guard: first (run,name) fires', guard.shouldFire('run-1', 'read_client') === true)
check('guard: same name again in same run does not fire', guard.shouldFire('run-1', 'read_client') === false)
check('guard: different name in same run fires', guard.shouldFire('run-1', 'file.search') === true)
check('guard: same name fires again on a new runId', guard.shouldFire('run-2', 'read_client') === true)
check('guard: still once per name inside the new run', guard.shouldFire('run-2', 'read_client') === false)
check('guard: empty runId never fires', guard.shouldFire('', 'read_client') === false)
check('guard: empty name never fires', guard.shouldFire('run-3', '   ') === false)
check('guard: state is per instance, not global', new NudgeGuard().shouldFire('run-1', 'read_client') === true)

// ── E. the piSession.ts wiring, sliced out of the source and executed ────────
const piSessionSrc = readFileSync(new URL('piSession.ts', import.meta.url), 'utf8')
const branchAt = piSessionSrc.indexOf("if (event.type === 'tool_execution_end')")
const subscriberEndAt = piSessionSrc.indexOf('\n  })', branchAt)
const endBranch = branchAt === -1 || subscriberEndAt === -1 ? '' : piSessionSrc.slice(branchAt, subscriberEndAt)
check('wiring: tool_execution_end branch located in piSession.ts', endBranch.length > 0)

const nbStart = endBranch.indexOf('const ghostName')
const nbEnd = endBranch.indexOf('const name = fromApiToolName', nbStart + 1)
// Anchor on the block body and walk back to its enclosing `if (` so a mutation of
// the gate CONDITION still yields a runnable slice: the behavioral assertion (a
// non-error frame must not nudge) then fails on its own name instead of the
// structural one failing first.
const blockOpen = nbStart === -1 ? -1 : endBranch.lastIndexOf('if (', nbStart)
const nudgeBlock =
  blockOpen === -1 || nbEnd === -1 ? '' : endBranch.slice(blockOpen, nbEnd)
check('wiring: isError-guarded nudge block sliced from the branch', nudgeBlock.length > 0)
check(
  'wiring: nudge block is gated on event.isError',
  /^if \(event\.isError\) \{/.test(nudgeBlock.trimStart()),
)

// The sliced block is plain JS, so run the real thing against a fake session.
// `toolCallIdField` is a private helper of piSession.ts; stubbed with its
// contract (a non-empty id → { toolCallId }).
let wiring = null
try {
  wiring = new Function(
    'event',
    'session',
    'runId',
    'sessionId',
    'dataRoot',
    'unknownToolNudgeGuard',
    'parseUnknownToolName',
    'unknownToolNudge',
    'toolResultText',
    'appendDiag',
    'toolCallIdField',
    'parseNamelessToolCall',
    'namelessToolNudge',
    'NAMELESS_TOOL_GUARD_KEY',
    'NAMELESS_TOOL_CALL',
    nudgeBlock,
  )
} catch (e) {
  check(`wiring: sliced block compiles (${e.message})`, false)
}

/** One run's worth of harness: fresh NudgeGuard, fake session, fake appendDiag. */
function harness(steerImpl) {
  const steered = []
  const rows = []
  const session = {
    steer: (text) => {
      steered.push(text)
      return steerImpl ? steerImpl(text) : Promise.resolve()
    },
  }
  const toolCallIdField = (event) =>
    typeof event.toolCallId === 'string' && event.toolCallId ? { toolCallId: event.toolCallId } : {}
  const h = {
    steered,
    rows,
    guard: new NudgeGuard(),
    fire(event, runId = 'run-A') {
      wiring(
        event,
        session,
        runId,
        'sess-1',
        '/data/root',
        h.guard,
        parseUnknownToolName,
        unknownToolNudge,
        toolResultText,
        (dataRoot, entry) => rows.push({ dataRoot, entry }),
        toolCallIdField,
        parseNamelessToolCall,
        namelessToolNudge,
        NAMELESS_TOOL_GUARD_KEY,
        NAMELESS_TOOL_CALL,
      )
    },
  }
  return h
}

const ghostEvent = (name, isError = true) => ({
  type: 'tool_execution_end',
  toolName: name,
  toolCallId: 'call-1',
  isError,
  result: { content: [{ type: 'text', text: `Tool ${name} not found` }], details: {} },
})

if (wiring) {
  const h = harness()
  h.fire(ghostEvent('read_client'))
  check('wiring: pi not-found result steers exactly once', h.steered.length === 1)
  check('wiring: steered text is the nudge for the parsed name', h.steered[0] === unknownToolNudge('read_client'))
  check('wiring: one diag row appended per nudge', h.rows.length === 1)
  check('wiring: diag row uses the appendDiag(dataRoot, …) seam', h.rows[0]?.dataRoot === '/data/root')
  const row = h.rows[0]?.entry ?? {}
  check('wiring: diag phase is tool.unknown_name.nudge', row.phase === 'tool.unknown_name.nudge')
  check('wiring: diag row is stamped sessionId + runId + ts', row.sessionId === 'sess-1' && row.runId === 'run-A' && typeof row.ts === 'number')
  check('wiring: diag row records the parsed name', row.parsedToolName === 'read_client')
  check('wiring: diag row carries the injected text', typeof row.nudge === 'string' && row.nudge === h.steered[0])
  check('wiring: diag row carries the pi toolCallId', row.toolCallId === 'call-1')

  h.fire(ghostEvent('read_client'))
  check('wiring: second identical rejection in the same run is silent', h.steered.length === 1 && h.rows.length === 1)
  h.fire(ghostEvent('read_client'), 'run-B')
  check('wiring: a new runId is nudged again', h.steered.length === 2)

  const h2 = harness()
  h2.fire({ ...ghostEvent('bash'), result: { content: [{ type: 'text', text: 'exit code 1' }], details: {} } })
  check('wiring: an ordinary failed tool does not steer', h2.steered.length === 0 && h2.rows.length === 0)
  h2.fire(ghostEvent('read_client', false))
  check('wiring: a non-error event is never nudged', h2.steered.length === 0 && h2.rows.length === 0)

  const h3 = harness(() => Promise.reject(new Error('not-streaming')))
  let threw = ''
  try {
    h3.fire(ghostEvent('read_client'))
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e)
  }
  check('wiring: a refusing session.steer never throws into the subscriber', threw === '')

  const h4 = harness()
  h4.fire({ type: 'tool_execution_end', toolName: 'read_client', isError: true, result: undefined })
  h4.fire({ type: 'tool_execution_end', toolName: 'read_client', isError: true, result: null })
  check('wiring: a resultless error frame is inert', h4.steered.length === 0 && h4.rows.length === 0)

  // Source-level: the block must not touch the run lifecycle, and the original
  // emit must stay intact (the nudge is additive to the branch).
  check('wiring: block never aborts or throws', !/\bthrow\b|abort|unsubscribe|endAgentToolRunContext/.test(nudgeBlock))
  check('wiring: steer is fired without await (never blocks the subscriber)', /void session\.steer\(/.test(nudgeBlock) && !/await session\.steer/.test(nudgeBlock))
  check('wiring: guard is consulted before any steer', nudgeBlock.indexOf('shouldFire(') < nudgeBlock.indexOf('session.steer('))
  check('wiring: nudge runs before the tool_end emit', endBranch.indexOf('parseUnknownToolName(') < endBranch.indexOf("kind: 'tool_end'"))
  check('wiring: original tool_end emit untouched', /message: event\.isError \? toolResultText\(event\.result\) : undefined/.test(endBranch) && /ok: !event\.isError/.test(endBranch))
  check('wiring: text read through toolResultText(event.result)', /parseUnknownToolName\(toolResultText\(event\.result\)\)/.test(nudgeBlock))
}

// ── F. guard state is per-run, not module-global ─────────────────────────────
const runFnAt = piSessionSrc.indexOf('export async function runPiGoal')
const guardDeclAt = piSessionSrc.indexOf('new NudgeGuard()')
check('per-run: piSession.ts instantiates NudgeGuard', guardDeclAt !== -1)
check('per-run: instantiation lives inside runPiGoal', runFnAt !== -1 && guardDeclAt > runFnAt)
check('per-run: guard declaration is indented (function scope)', /^\s{2,}const \w+ = new NudgeGuard\(\)/m.test(piSessionSrc))
check('per-run: no module-level NudgeGuard', !/^const \w+ = new NudgeGuard\(\)/m.test(piSessionSrc))
check('per-run: exactly one NudgeGuard instance per file', (piSessionSrc.match(/new NudgeGuard\(/g) || []).length === 1)
check('per-run: shouldFire is keyed on the run runId', /shouldFire\(runId,/.test(piSessionSrc))
check('module: piSession imports the pure module', /from '\.\/unknownToolNudge'/.test(piSessionSrc))
check('module: unknownToolNudge.ts stays electron/fs free', !/(^|\n)\s*import[^\n]*from '(electron|fs|path|os|node:)/.test(readFileSync(new URL('unknownToolNudge.ts', import.meta.url), 'utf8')))

// ── G. the agentWorker.ts (sandboxed worker) wiring, sliced and executed ────
//
// The worker is the DEFAULT product seat: `resolveRunPath(agentSandbox, …)` in
// agentIpc.ts returns 'sandboxed-worker' whenever agentSandbox is true and
// DEFAULT_SETTINGS.agentSandbox === true, so the piSession-only wiring of family E
// left #149 live on a stock install. Same technique as E — the REAL branch text is
// read out of agentWorker.ts, compiled, and run against a fake session / fake emit /
// fake sandboxDebug, so a reverted worker line fails a behavioural assertion by name.
const workerSrc = readFileSync(new URL('sandbox/agentWorker.ts', import.meta.url), 'utf8')
const wBranchAt = workerSrc.indexOf("if (e.type === 'tool_execution_end')")
const wSubscriberEnd = wBranchAt === -1 ? -1 : workerSrc.indexOf('\n  })', wBranchAt)
const workerBranch =
  wBranchAt === -1 || wSubscriberEnd === -1 ? '' : workerSrc.slice(wBranchAt, wSubscriberEnd)
check('worker: tool_execution_end branch located in agentWorker.ts', workerBranch.length > 0)

// Anchor on the block BODY and walk back to its enclosing `if (`, so mutating the
// gate condition still yields a runnable slice (cf. the M11 note in lane-d.md).
const wBodyAt = workerBranch.indexOf('const ghostName')
const wEmitGateAt = workerBranch.indexOf('if (!toolNames.includes(e.toolName)', wBodyAt + 1)
const wBlockOpen = wBodyAt === -1 ? -1 : workerBranch.lastIndexOf('if (', wBodyAt)
const workerBlock =
  wBlockOpen === -1 || wEmitGateAt === -1 ? '' : workerBranch.slice(wBlockOpen, wEmitGateAt)
check('worker: nudge block sliced from the worker branch', workerBlock.length > 0)
// Comment-stripped view for every MUST-NOT-HAPPEN assertion: the block's own prose
// names the seams it refuses to use (`appendDiag`, "never aborts"), and a source
// assertion that fails because of a comment would be a lie about the behaviour.
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const workerCode = stripComments(workerBlock)
check('worker: sliced block has a code body', workerCode.trim().length > 0)
check('worker: nudge block is gated on e.isError', /^if \(e\.isError\) \{/.test(workerBlock.trimStart()))
check(
  'worker: block reads the result through toolResultText(e.result)',
  /parseUnknownToolName\(toolResultText\(e\.result\)\)/.test(workerBlock),
)
check(
  'worker: block reuses the shared helpers and copies no wording',
  /unknownToolNudge\(ghostName\)/.test(workerCode) &&
    !/is not a tool|Closest real tools|not placeholders/.test(workerCode),
)
check(
  'worker: diag uses the worker stderr-gated seam (sandboxDebug), not appendDiag',
  /sandboxDebug\(/.test(workerCode) && !/\bappendDiag\(|workerAppendDiag\(/.test(workerCode),
)
check('worker: the nudge adds at most one diag line', (workerCode.match(/sandboxDebug\(/g) || []).length === 1)
check('worker: no new file append from inside the sandbox', !/appendFileSync|writeFileSync|createWriteStream/.test(workerCode))
check('worker: guard is consulted before any steer', workerCode.indexOf('shouldFire(') < workerCode.indexOf('session.steer('))
check(
  'worker: steer is fired without await (never blocks the subscriber)',
  /void session\.steer\(/.test(workerCode) && !/await session\.steer/.test(workerCode),
)
check('worker: block never aborts or throws', !/\bthrow\b|abort|unsubscribe/.test(workerCode))
check('worker: nudge fires before the tool_end emit in the same branch', workerBlock.length > 0 && wBodyAt < wEmitGateAt)
check(
  'worker: original tool_end emit untouched',
  /message: e\.isError \? toolResultText\(e\.result\) : undefined/.test(workerBranch) &&
    /ok: !e\.isError/.test(workerBranch) &&
    /kind: 'tool_end'/.test(workerBranch),
)
check('worker: agentWorker imports the pure module', /from '\.\.\/unknownToolNudge'/.test(workerSrc))

// per-run, not module-global (the worker session is RESIDENT across runs).
const wRunGoalAt = workerSrc.indexOf('async function runGoal(')
const wGuardDeclAt = workerSrc.indexOf('new NudgeGuard()')
check('worker per-run: agentWorker instantiates NudgeGuard', wGuardDeclAt !== -1)
check(
  'worker per-run: instantiation lives inside runGoal',
  wRunGoalAt !== -1 && wGuardDeclAt > wRunGoalAt,
)
check(
  'worker per-run: guard instance is in scope of the subscriber',
  wGuardDeclAt !== -1 && wGuardDeclAt < wBranchAt,
)
check('worker per-run: guard declaration is indented (function scope)', /^\s{2,}const \w+ = new NudgeGuard\(\)/m.test(workerSrc))
check('worker per-run: no module-level NudgeGuard in agentWorker', !/^const \w+ = new NudgeGuard\(\)/m.test(workerSrc))
check('worker per-run: exactly one NudgeGuard in agentWorker', (workerSrc.match(/new NudgeGuard\(/g) || []).length === 1)
check('worker per-run: shouldFire is keyed on the run runId', /shouldFire\(runId,/.test(workerSrc))

// `builtinToolCallIdField` is private to agentWorker.ts; stubbed with its documented
// contract (a non-empty string id → { toolCallId }), exactly as E stubs piSession's
// toolCallIdField. traceCategoryField + toolResultText are the REAL modules.
let workerWiring = null
try {
  workerWiring = new Function(
    'e',
    'session',
    'runId',
    'sessionId',
    'toolNames',
    'loudAgentToolNames',
    'emit',
    'unknownToolNudgeGuard',
    'sandboxDebug',
    'builtinToolCallIdField',
    'traceCategoryField',
    'toolResultText',
    'parseUnknownToolName',
    'unknownToolNudge',
    'parseNamelessToolCall',
    'namelessToolNudge',
    'NAMELESS_TOOL_GUARD_KEY',
    'NAMELESS_TOOL_CALL',
    workerBranch,
  )
} catch (err) {
  check(`worker: sliced branch compiles (${err.message})`, false)
}

/** One worker run's worth of harness: fresh guard, fake session/emit/sandboxDebug. */
function workerHarness(steerImpl) {
  const steered = []
  const diagLines = []
  const emitted = []
  const session = {
    steer: (text) => {
      steered.push(text)
      return steerImpl ? steerImpl(text) : Promise.resolve()
    },
  }
  const builtinToolCallIdField = (id) => (typeof id === 'string' && id ? { toolCallId: id } : {})
  const h = {
    steered,
    diagLines,
    emitted,
    guard: new NudgeGuard(),
    fire(event, runId = 'run-A', toolNames = []) {
      workerWiring(
        event,
        session,
        runId,
        'sess-1',
        toolNames,
        new Set(),
        (ev) => emitted.push(ev),
        h.guard,
        (step) => diagLines.push(step),
        builtinToolCallIdField,
        traceCategoryField,
        toolResultText,
        parseUnknownToolName,
        unknownToolNudge,
        parseNamelessToolCall,
        namelessToolNudge,
        NAMELESS_TOOL_GUARD_KEY,
        NAMELESS_TOOL_CALL,
      )
    },
  }
  return h
}

const wGhost = (name, isError = true, text = `Tool ${name} not found`) => ({
  type: 'tool_execution_end',
  toolName: name,
  toolCallId: 'call-1',
  isError,
  result: { content: [{ type: 'text', text }], details: {} },
})

if (workerWiring) {
  // (a) unknown-tool error → exactly one steer, with the shared nudge text.
  const w1 = workerHarness()
  w1.fire(wGhost('read_client'))
  check('worker: pi not-found result steers exactly once', w1.steered.length === 1)
  check(
    'worker: steered text is the shared nudge for the parsed name',
    w1.steered[0] === unknownToolNudge('read_client'),
  )
  check('worker: one diag line per nudge', w1.diagLines.length === 1)
  check(
    'worker: diag line names the phase, the run and the parsed name',
    /tool\.unknown_name\.nudge/.test(w1.diagLines[0] || '') &&
      /run=run-A/.test(w1.diagLines[0] || '') &&
      /parsed=read_client/.test(w1.diagLines[0] || ''),
  )

  // (e) the worker's own tool_end emit still happens, unchanged, in the SAME event.
  check('worker: the tool_end emit still fires in the nudge event', w1.emitted.length === 1)
  const wRow = w1.emitted[0] ?? {}
  const wCall = wRow.call ?? {}
  check(
    'worker: emit row is the unchanged tool_end shape',
    wRow.kind === 'tool_end' && wRow.ok === false && wRow.sessionId === 'sess-1' && wRow.runId === 'run-A',
  )
  check(
    'worker: emit row still carries the pi sentence as message',
    wRow.message === 'Tool read_client not found' && 'result' in wRow,
  )
  check(
    'worker: emit row keeps call identity (name, toolCallId, traceCategory)',
    wCall.name === 'read_client' &&
      wCall.toolCallId === 'call-1' &&
      wCall.traceCategory === traceCategoryField('read_client').traceCategory,
  )

  // (b) a second identical rejection in the same run is silent — but still emits.
  w1.fire(wGhost('read_client'))
  check(
    'worker: second identical rejection in the same run is silent',
    w1.steered.length === 1 && w1.diagLines.length === 1 && w1.emitted.length === 2,
  )

  // (c) a new runId nudges again (resident session, per-run guard).
  w1.fire(wGhost('read_client'), 'run-B')
  check('worker: a new runId is nudged again', w1.steered.length === 2 && w1.diagLines.length === 2)

  // (d) a non-error result never nudges, and an ordinary failure never nudges.
  const w2 = workerHarness()
  w2.fire(wGhost('read_client', false))
  check('worker: a non-error event is never nudged', w2.steered.length === 0 && w2.diagLines.length === 0)
  check('worker: a non-error event still emits its tool_end row', w2.emitted.length === 1 && w2.emitted[0].ok === true)
  const w3 = workerHarness()
  w3.fire(wGhost('bash', true, 'exit code 1'))
  check('worker: an ordinary failed tool does not steer', w3.steered.length === 0 && w3.diagLines.length === 0)
  w3.fire(wGhost('read_client'))
  check('worker: the nudge is independent of the emit gate', w3.steered.length === 1 && w3.emitted.length === 2)

  // the emit gate itself is untouched: a bridged name still emits nothing.
  const w4 = workerHarness()
  w4.fire(wGhost('artifact_import'), 'run-A', ['artifact_import'])
  check(
    'worker: suppressed (bridged) tool rows still emit nothing but are still nudged',
    w4.emitted.length === 0 && w4.steered.length === 1,
  )

  // failure modes: a refusing steer, and a resultless frame, must stay inert.
  const w5 = workerHarness(() => Promise.reject(new Error('not-streaming')))
  let wThrew = ''
  try {
    w5.fire(wGhost('read_client'))
  } catch (err) {
    wThrew = err instanceof Error ? err.message : String(err)
  }
  check('worker: a refusing session.steer never throws into the subscriber', wThrew === '')

  const w6 = workerHarness()
  w6.fire({ type: 'tool_execution_end', toolName: 'read_client', isError: true, result: undefined })
  w6.fire({ type: 'tool_execution_end', toolName: 'read_client', isError: true, result: null })
  check('worker: a resultless error frame is inert', w6.steered.length === 0 && w6.diagLines.length === 0)
}

// ── H. QA-1029b: the NAMELESS refusal (`Tool  not found`) ────────────────────
//
// The shared pool sometimes streams a `tool_calls` entry whose `function.name` is
// the empty string, so pi answers `Tool  not found`. `parseUnknownToolName` refuses
// that text by design (no name to correct) which is exactly why nothing used to
// steer and the model retried the dead call until the turn's budget died. The two
// predicates must stay DISJOINT: one rejection, one corrector.
check(
  'nameless: pi’s nameless sentence → true',
  parseNamelessToolCall('Tool  not found') === true,
)
check(
  'nameless: leading/trailing whitespace + newlines tolerated',
  parseNamelessToolCall('\n\t  Tool  not found  \r\n') === true &&
    parseNamelessToolCall('Tool not found') === true,
)
check('nameless: a NAMED sentence → false', parseNamelessToolCall('Tool read_client not found') === false)
check('nameless: registry "Unknown tool: …" text → false', parseNamelessToolCall(registryMessage) === false)
check(
  'nameless: multi-line text merely containing the sentence → false',
  parseNamelessToolCall('ran step\nTool  not found\nmore output') === false,
)
check('nameless: empty string → false', parseNamelessToolCall('') === false)
check('nameless: non-string is inert', parseNamelessToolCall(undefined) === false)

// the two predicates never both claim the same pi sentence.
check(
  'nameless: predicates stay disjoint in both directions',
  parseNamelessToolCall('Tool  not found') === true &&
    parseUnknownToolName('Tool  not found') === null &&
    parseNamelessToolCall('Tool x not found') === false &&
    parseUnknownToolName('Tool x not found') === 'x',
)
check(
  'nameless: sentinel is the empty name and the guard key is non-empty',
  NAMELESS_TOOL_CALL === '' && typeof NAMELESS_TOOL_GUARD_KEY === 'string' && NAMELESS_TOOL_GUARD_KEY.length > 0,
)

// the corrective line: says what happened, blames the format not the tooling,
// tells the model to re-issue the SAME step with an exact name — and invents
// nothing it cannot know.
const nlNudge = namelessToolNudge(POOL)
const nlCandidates = [...nlNudge.matchAll(/`[^`]+`/g)].map((m) => m[0])
check('nameless nudge: non-empty and says nothing ran', nlNudge.trim().length > 40 && /nothing ran/.test(nlNudge))
check(
  'nameless nudge: says it is a reply-format fault, not a missing tool',
  /reply-format fault/.test(nlNudge) && /not a missing tool/.test(nlNudge),
)
check(
  'nameless nudge: tells it to re-issue the SAME step with an exact name',
  /Re-issue the SAME step/.test(nlNudge) && /exact name/.test(nlNudge),
)
check('nameless nudge: names at most 6 backticked candidates', nlCandidates.length > 0 && nlCandidates.length <= 6)
check(
  'nameless nudge: never claims the reply was cut (that is the length notice)',
  !/truncat|cut off|too long|length limit|budget/i.test(nlNudge),
)
check('nameless nudge: prints no token count and no model name', !/\btokens?\b/i.test(nlNudge) && !/\bmodel\b/i.test(nlNudge))
check(
  'nameless nudge: lists only names from the given pool (claims no unknown candidate)',
  nlCandidates.every((q) => {
    const bare = q.slice(1, -1)
    return POOL.some((n) => n === bare || callableNameOf(n) === bare)
  }),
)
// the tail is capped even when the pool is huge — the steer must stay one line.
const nlMany = namelessToolNudge(Array.from({ length: 40 }, (_, i) => `tool_${i}`))
check(
  'nameless nudge: caps the tail at 6 names on a 40-name pool',
  [...nlMany.matchAll(/`[^`]+`/g)].length === 6,
)
check('nameless nudge: an empty pool still yields an actionable line', namelessToolNudge([]).trim().length > 40)

// the gate's own mutation target: this must be a REAL predicate, not a constant.
const nudgeSrc = readFileSync(new URL('unknownToolNudge.ts', import.meta.url), 'utf8')
check(
  'nameless: parseNamelessToolCall is not a constant (mutation target)',
  /export function parseNamelessToolCall\(text: string\): boolean \{\s*return typeof text === 'string' && PI_NAMELESS_TOOL_RE\.test\(text\)/.test(
    nudgeSrc,
  ),
)

// ── I. both seats steer the nameless case, inside the same isError block ─────
// Source-level first: a reverted import or a dropped call reddens by name.
check(
  'nameless wiring: piSession imports the nameless trio',
  /parseNamelessToolCall/.test(piSessionSrc.match(/from '\.\/unknownToolNudge'/s) ? piSessionSrc : '') &&
    /namelessToolNudge/.test(piSessionSrc) &&
    /NAMELESS_TOOL_GUARD_KEY/.test(piSessionSrc),
)
check(
  'nameless wiring: agentWorker imports the nameless trio',
  /parseNamelessToolCall/.test(workerSrc) &&
    /namelessToolNudge/.test(workerSrc) &&
    /NAMELESS_TOOL_GUARD_KEY/.test(workerSrc),
)
check(
  'nameless wiring: piSession steers namelessToolNudge() from the isError block',
  /if \(event\.isError\) \{/.test(nudgeBlock) &&
    /parseNamelessToolCall\(/.test(nudgeBlock) &&
    /namelessToolNudge\(\)/.test(nudgeBlock),
)
check(
  'nameless wiring: the worker steers namelessToolNudge() from the e.isError block',
  /^if \(e\.isError\) \{/.test(workerBlock.trimStart()) &&
    /parseNamelessToolCall\(/.test(workerBlock) &&
    /namelessToolNudge\(\)/.test(workerBlock),
)
check(
  'nameless wiring: the nameless steer sits in the SAME block as the ghost-name branch',
  nudgeBlock.indexOf('parseNamelessToolCall(') !== -1 &&
    nudgeBlock.indexOf('parseUnknownToolName(') !== -1 &&
    nudgeBlock.indexOf('parseNamelessToolCall(') > nudgeBlock.indexOf('if (event.isError)') &&
    workerBlock.indexOf('parseNamelessToolCall(') !== -1 &&
    workerBlock.indexOf('parseUnknownToolName(') !== -1,
)
check(
  'nameless wiring: the diag records nameless: true (host) / nameless=true (worker)',
  /nameless: true/.test(nudgeBlock) && /nameless=true/.test(workerBlock),
)
check(
  'nameless wiring: guard fires on a distinct sentinel, not on the ghost name',
  /shouldFire\(runId, nudgeKey\)/.test(nudgeBlock) &&
    /shouldFire\(runId, nudgeKey\)/.test(workerBlock) &&
    /NAMELESS_TOOL_GUARD_KEY/.test(nudgeBlock) &&
    /NAMELESS_TOOL_GUARD_KEY/.test(workerBlock),
)

if (wiring) {
  // Behavioural: the real sliced piSession block, fed pi's nameless sentence.
  const hn = harness()
  hn.fire(wGhost('', true, 'Tool  not found'))
  check('nameless wiring: a nameless rejection steers exactly once', hn.steered.length === 1)
  check(
    'nameless wiring: steered text is the NAMELESS nudge, not the ghost-name one',
    hn.steered[0] === namelessToolNudge() && !/is not a tool/.test(hn.steered[0] || ''),
  )
  const nrow = hn.rows[0]?.entry ?? {}
  check(
    'nameless wiring: diag row is nameless:true on the same phase + seam',
    nrow.phase === 'tool.unknown_name.nudge' &&
      nrow.nameless === true &&
      nrow.sessionId === 'sess-1' &&
      nrow.runId === 'run-A' &&
      typeof nrow.ts === 'number',
  )
  check('nameless wiring: diag row records the empty parsed name', nrow.parsedToolName === '')
  check('nameless wiring: diag row carries the injected text', nrow.nudge === hn.steered[0])
  check('nameless wiring: diag row carries the pi toolCallId', nrow.toolCallId === 'call-1')

  hn.fire(wGhost('', true, 'Tool  not found'))
  check(
    'nameless wiring: a second nameless rejection in the same run is silent',
    hn.steered.length === 1 && hn.rows.length === 1,
  )
  hn.fire(wGhost('', true, 'Tool  not found'), 'run-B')
  check('nameless wiring: a new runId is nudged again', hn.steered.length === 2 && hn.rows.length === 2)

  // both faults in ONE run: the guards are keyed separately, so the model gets
  // one correction per fault and never two for one rejection.
  const hb = harness()
  hb.fire(wGhost('', true, 'Tool  not found'))
  hb.fire(wGhost('read_client'))
  check(
    'nameless wiring: a nameless fault and a ghost name in one run nudge separately',
    hb.steered.length === 2 &&
      hb.steered[0] === namelessToolNudge() &&
      hb.steered[1] === unknownToolNudge('read_client'),
  )

  const hn2 = harness()
  hn2.fire(wGhost('bash', true, 'exit code 1'))
  check('nameless wiring: an ordinary failed tool still does not steer', hn2.steered.length === 0 && hn2.rows.length === 0)
  hn2.fire(wGhost('', false, 'Tool  not found'))
  check('nameless wiring: a non-error nameless frame is never nudged', hn2.steered.length === 0 && hn2.rows.length === 0)
}

if (workerWiring) {
  const wn = workerHarness()
  wn.fire(wGhost('', true, 'Tool  not found'))
  check('nameless worker: a nameless rejection steers exactly once', wn.steered.length === 1)
  check(
    'nameless worker: steered text is the NAMELESS nudge',
    wn.steered[0] === namelessToolNudge(),
  )
  check('nameless worker: one diag line, marked nameless', wn.diagLines.length === 1 && /nameless=true/.test(wn.diagLines[0] || ''))
  check(
    'nameless worker: diag line names the phase, the run and an empty parsed name',
    /tool\.unknown_name\.nudge/.test(wn.diagLines[0] || '') && /run=run-A/.test(wn.diagLines[0] || '') && /parsed= /.test(wn.diagLines[0] || ''),
  )
  check('nameless worker: the tool_end emit still fires for the nameless call', wn.emitted.length === 1)
  wn.fire(wGhost('', true, 'Tool  not found'))
  check(
    'nameless worker: a second nameless rejection in the same run is silent but still emits',
    wn.steered.length === 1 && wn.diagLines.length === 1 && wn.emitted.length === 2,
  )
  wn.fire(wGhost('', true, 'Tool  not found'), 'run-B')
  check('nameless worker: a new runId is nudged again', wn.steered.length === 2 && wn.diagLines.length === 2)
  const wb = workerHarness()
  wb.fire(wGhost('', true, 'Tool  not found'))
  wb.fire(wGhost('read_client'))
  check(
    'nameless worker: nameless and ghost-name faults nudge separately in one run',
    wb.steered.length === 2 &&
      wb.steered[0] === namelessToolNudge() &&
      wb.steered[1] === unknownToolNudge('read_client'),
  )
}

// ── J. the renderer label for a nameless tool row ───────────────────────────
const streamRowsSrc = readFileSync(
  new URL('../../renderer/src/chat/StreamRows.tsx', import.meta.url),
  'utf8',
)
check(
  'row: StreamRows renders chat.toolNameless when toolName is empty',
  /!isAsk && !message\.toolName \? t\(locale, 'chat\.toolNameless'\) : null/.test(streamRowsSrc) &&
    /\{isAsk \? t\(locale, 'chat\.askTrace'\) : [^\n]*message\.toolName[^\n]*\}/.test(streamRowsSrc),
)
check(
  'row: the empty-name row still keeps the raw error text in `title`',
  /title=\{[^}]*message\.content[^}]*\}/.test(streamRowsSrc),
)

const i18nSource = readFileSync(
  new URL('../../renderer/src/i18n/i18n.ts', import.meta.url),
  'utf8',
)
check(
  'i18n: chat.toolNameless is in the union AND both dictionaries',
  (i18nSource.match(/\| 'chat\.toolNameless'/g) || []).length === 1 &&
    (i18nSource.match(/'chat\.toolNameless':/g) || []).length === 2,
)
check(
  'i18n: zh copy is 未命名的工具调用 and en copy is Unnamed tool call',
  /'chat\.toolNameless': '未命名的工具调用'/.test(i18nSource) &&
    /'chat\.toolNameless': 'Unnamed tool call'/.test(i18nSource),
)
for (const packDir of readdirSync(joinPath(process.cwd(), 'apps/desktop/resources/plugins')).filter(
  (d) => d.startsWith('locale-'),
)) {
  const pack = JSON.parse(
    readFileSync(
      joinPath(process.cwd(), 'apps/desktop/resources/plugins', packDir, 'hostLocales.json'),
      'utf8',
    ),
  )
  const body = Object.values(pack)[0] ?? {}
  check(
    `${packDir}: hostLocales.json carries a non-empty chat.toolNameless`,
    typeof body['chat.toolNameless'] === 'string' && body['chat.toolNameless'].trim().length > 0,
  )
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
