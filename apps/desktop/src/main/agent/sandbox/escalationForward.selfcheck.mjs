#!/usr/bin/env node
/**
 * escalationForward selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/escalationForward.selfcheck.mjs
 *
 * P7.2b (Step 4): approved escalation grants flow from main into the sandboxed
 * worker. The grant is now the whole command ({ argsHash, expiresAt }) — no
 * requestedMode. Two seams are exercised against the REAL code:
 *   1. approvalQueue.setEscalationGrantForwarder — the hook fires on an
 *      approved escalation with the full EscalationGrant.
 *   2. agentWorker.storeWorkerEscalationGrant / consumeWorkerEscalationGrant —
 *      one-shot consume, cap 3, lazy expiry purge.
 *
 * agentWorker.ts imports the whole worker graph (pi-coding-agent, typebox,
 * memory/harness/todo/subagent modules, winToken/koffi, electron) and its
 * module body would start the readline loop on import. The load hook stubs
 * every non-stdlib dependency and the require.main guard keeps the loop from
 * running under Node typeless ESM — same mechanism as tokenSelfTest.selfcheck.mjs.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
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
  load(url, context, nextLoad) {
    const stub = (source) => ({ format: 'module', source, shortCircuit: true })

    if (url.includes('/node_modules/electron/')) {
      return stub('export const ipcMain = {}; export const BrowserWindow = class {};')
    }
    if (url.includes('/node_modules/koffi/')) {
      return stub(`
        const k = new Proxy(function () {}, {
          get(_t, prop) {
            if (prop === 'sizeof') return () => 16
            if (prop === 'decode') return { string16: () => '' }
            return function () { return {} }
          },
          apply() { return {} }
        })
        export default k
      `)
    }
    if (url.includes('/node_modules/@earendil-works/pi-coding-agent/')) {
      return stub(`
        export const createAgentSession = () => { throw new Error('stub') }
        export class DefaultResourceLoader {}
        export const SettingsManager = { inMemory: () => ({}) }
        export const ModelRuntime = { create: async () => ({}) }
        export const defineTool = () => ({})
      `)
    }
    if (url.includes('/node_modules/typebox/')) {
      return stub(`
        export const Type = {
          Object: () => ({}), Array: () => ({}), Any: () => ({}),
          Optional: (x) => x, Enum: () => ({}), String: () => ({}),
        }
      `)
    }

    // ── agentWorker.ts dependency stubs (import-shape only; helpers are real) ──
    const stubs = {
      '/agent/resolveModel.ts': `export const resolveModel = () => ({})`,
      '/agent/llmConfig.ts': `export const resolveLlmConfig = () => ({})`,
      '/settings/store.ts': `export const setSettingsDataRoot = () => {}`,
      '/agent/modelAuth.ts': `export const ensureCustomProvidersRegistered = async () => {}`,
      '/agent/systemPrompt.ts': `export const buildSystemPrompt = () => ''`,
      '/agent/shellDetect.ts': `export const detectShellRuntime = () => ({})`,
      '/agent/agentErrors.ts': `export const classifyAgentError = (m) => ({ message: m, code: 'E_STUB' })`,
      '/agent/bashGuard.ts': `export const createBashWithHardTimeout = () => ({}); export const setWorkerGrantConsumer = (fn) => { globalThis.__wiredWorkerGrantConsumer = fn }`,
      '/agent/sandboxToolGuards.ts': `export const wrapFileToolDefinitions = () => ({ read: {}, write: {}, edit: {} })`,
      '/agent/sandbox/workerPiTools.ts': `export class PendingToolBridge {}; export const createWorkerToolsExtension = () => () => {}`,
      '/agent/memory/memoryTools.ts': `export const memoryExtension = () => {}; export const MEMORY_TOOL_NAMES = []; export const isMemoryToolName = () => false`,
      '/agent/harness/harnessTools.ts': `export const harnessExtension = () => {}`,
      '/agent/harness/harnessStore.ts': `export const loadHarnessState = async () => ''; export const formatPromptNotesForPrompt = () => ''`,
      '/agent/memory/memoryPolicy.ts': `export const buildMemoryPolicyAppendix = () => ''`,
      '/agent/memory/memoryLearn.ts': `export const onUserMessage = () => {}; export const onAssistantTurnEnd = () => {}; export const runEndLearn = async () => {}; export const resetMemoryLearn = () => {}; export const createMemoryOpsExecutor = () => ({})`,
      '/agent/followUps.ts': `export const assistantMessageText = () => ''`,
      '/agent/todo/todoTool.ts': `export const todoExtension = () => {}; export const TODO_TOOL_NAME = 'todo'; export const beginTodoRunContext = () => {}; export const endTodoRunContext = () => {}; export const runWithTodoContext = (_id, fn) => fn()`,
      '/agent/todo/todoStore.ts': `export const getTodoState = () => ({ tasks: [], nextId: 1 }); export const setTodoState = () => {}; export const emitTodoSnapshot = () => {}`,
      '/agent/subagent/subagentTool.ts': `export const subagentExtension = () => {}; export const AGENT_TOOL_NAME = 'agent'; export const GET_SUBAGENT_RESULT_TOOL_NAME = 'get_subagent_result'; export const STEER_SUBAGENT_TOOL_NAME = 'steer_subagent'; export const beginSubagentRunContext = () => {}; export const endSubagentRunContext = () => {}; export const runWithSubagentContext = (_id, fn) => fn(); export const cancelAllSubagents = () => {}; export const cancelAndDrainSubagents = async () => {}`,
      '/agent/piSessionStore.ts': `export const openPiSessionManager = () => ({}); export const findLastUserEntryParentId = () => ({ kind: 'root' })`,
      '/agent/agentPaths.ts': `export const agentDir = () => ''; export const authPath = () => ''; export const modelsPath = () => ''`,
      '/agent/askUserTool.ts': `export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'`,
      '/agent/sandbox/networkLock.ts': `export const installNetworkLock = () => {}`,
      '/agent/sandbox/fsJail.ts': `export const installFsJail = () => {}`,
      '/agent/sandbox/winToken.ts': `export const verifyTokenHardening = () => ({ ok: true, mismatches: [] })`,
    }
    for (const [suffix, source] of Object.entries(stubs)) {
      if (url.includes(suffix)) return stub(source)
    }

    return nextLoad(url, context)
  },
})

const approval = await import('../approvalQueue.ts')
const worker = await import('./agentWorker.ts')

let failed = 0
function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

async function run() {
  const {
    setEscalationGrantForwarder,
    beginApprovalRunContext,
    endApprovalRunContext,
    requestEscalation,
    resolveApproval,
    listPending,
    listEscalationGrants,
  } = approval

  // ── forwarder: fires on approved escalation with the full grant (no mode) ──
  const forwarded = []
  setEscalationGrantForwarder((runId, grant) => forwarded.push({ runId, grant }))

  beginApprovalRunContext('sF', 'runF', () => {}, { approval: 'ask' })
  const dF = requestEscalation('runF', {
    justification: 'need it',
    argsHash: 'hashF',
  })
  const itemF = listPending().find((i) => i.runId === 'runF')
  check(itemF != null, 'escalation parked for forwarder test')
  check(resolveApproval(itemF.id, true).ok === true, 'approve escalation → ok:true')

  check(forwarded.length === 1, 'forwarder invoked exactly once')
  check(forwarded[0]?.runId === 'runF', 'forwarder carries runId')
  check(forwarded[0]?.grant.argsHash === 'hashF', 'forwarder carries argsHash')
  check(forwarded[0]?.grant.requestedMode === undefined, 'forwarder carries no requestedMode')
  check(typeof forwarded[0]?.grant.expiresAt === 'number', 'forwarder carries numeric expiresAt')
  check(forwarded[0]?.grant.used === false, 'forwarder grant starts unconsumed')
  check((await dF) === 'approved', 'escalation promise approved')
  endApprovalRunContext('runF')

  // ── 'never' → direct forward, no pending item ──
  beginApprovalRunContext('sD', 'runD', () => {}, { approval: 'never' })
  const beforeD = forwarded.length
  const dD = requestEscalation('runD', { justification: 'why', argsHash: 'hashD' })
  check((await dD) === 'approved', "'never' resolves approved")
  check(listPending().filter((i) => i.runId === 'runD').length === 0, "'never' parks nothing")
  check(forwarded.length === beforeD + 1, "'never' forwarder invoked once")
  const gD = forwarded[forwarded.length - 1]
  check(gD?.runId === 'runD', "'never' forwarder carries runId")
  check(gD?.grant.argsHash === 'hashD', "'never' forwarder carries argsHash")
  check(gD?.grant.requestedMode === undefined, "'never' forwarder carries no requestedMode")
  check(typeof gD?.grant.expiresAt === 'number', "'never' forwarder carries expiresAt")
  endApprovalRunContext('runD')

  // ── no forwarder set: grant still stored main-side ──
  setEscalationGrantForwarder(null)
  beginApprovalRunContext('sM', 'runM', () => {}, { approval: 'ask' })
  const dM = requestEscalation('runM', {
    justification: 'j',
    argsHash: 'hashM',
  })
  const itemM = listPending().find((i) => i.runId === 'runM')
  resolveApproval(itemM.id, true)
  check(listEscalationGrants('runM').length === 1, 'no forwarder: main-side grant still stored')
  await dM
  endApprovalRunContext('runM')

  // ── worker store: cap 3, one-shot consume, lazy expiry purge ──
  const { storeWorkerEscalationGrant, consumeWorkerEscalationGrant, wireWorkerGrantConsumer, deliverWorkerEscalationGrant } = worker

  const live = () => Date.now() + 60_000
  storeWorkerEscalationGrant({ argsHash: 'c1', expiresAt: live() })
  storeWorkerEscalationGrant({ argsHash: 'c2', expiresAt: live() })
  storeWorkerEscalationGrant({ argsHash: 'c3', expiresAt: live() })
  storeWorkerEscalationGrant({ argsHash: 'c4', expiresAt: live() })
  check(consumeWorkerEscalationGrant('c1') != null, 'cap: grant 1 retained')
  check(consumeWorkerEscalationGrant('c2') != null, 'cap: grant 2 retained')
  check(consumeWorkerEscalationGrant('c3') != null, 'cap: grant 3 retained')
  check(consumeWorkerEscalationGrant('c4') === undefined, 'cap: 4th grant dropped')

  storeWorkerEscalationGrant({ argsHash: 'once', expiresAt: live() })
  const first = consumeWorkerEscalationGrant('once')
  check(typeof first?.expiresAt === 'number', 'one-shot: first consume returns expiresAt')
  check(first?.requestedMode === undefined, 'one-shot: consume carries no requestedMode')
  check(consumeWorkerEscalationGrant('once') === undefined, 'one-shot: second consume → undefined')

  storeWorkerEscalationGrant({ argsHash: 'exp', expiresAt: Date.now() + 30 })
  await new Promise((r) => setTimeout(r, 60))
  check(consumeWorkerEscalationGrant('exp') === undefined, 'expiry: consume purges expired grant')

  // ── wired joint: agentWorker's async consumer over the REAL grant store ──
  wireWorkerGrantConsumer()
  check(typeof globalThis.__wiredWorkerGrantConsumer === 'function', 'wiring registers a grant consumer')
  storeWorkerEscalationGrant({ argsHash: 'joint', expiresAt: live() })
  const joint1 = await globalThis.__wiredWorkerGrantConsumer('joint', 'why')
  check(typeof joint1?.expiresAt === 'number', 'wired consumer returns expiresAt')
  check(joint1?.requestedMode === undefined, 'wired consumer carries no requestedMode')

  // ── no-grant request path: consumer sends escalation-request + awaits grant ──
  const outQueue = []
  const origWrite = process.stdout.write
  process.stdout.write = (chunk) => {
    outQueue.push(String(chunk))
    return true
  }
  const pendingReq = globalThis.__wiredWorkerGrantConsumer('noreq', 'because')
  process.stdout.write = origWrite

  check(outQueue.length === 1, 'no-grant consumer sends exactly one escalation-request')
  const reqMsg = outQueue[0] ? JSON.parse(String(outQueue[0]).trim()) : null
  check(reqMsg?.type === 'escalation-request', 'request carries type escalation-request')
  check(reqMsg?.argsHash === 'noreq', 'request carries argsHash')
  check(reqMsg?.requestedMode === undefined, 'request carries no requestedMode')
  check(reqMsg?.justification === 'because', 'request carries justification')

  deliverWorkerEscalationGrant({ argsHash: 'noreq', expiresAt: live() })
  const reqGrant = await pendingReq
  check(typeof reqGrant?.expiresAt === 'number', 'injected grant resolves the pending request')
  check(reqGrant?.requestedMode === undefined, 'resolved grant carries no requestedMode')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
