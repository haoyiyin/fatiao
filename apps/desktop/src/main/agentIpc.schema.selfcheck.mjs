#!/usr/bin/env node
/**
 * agentIpc schema selfcheck — run:
 *   node apps/desktop/src/main/agentIpc.schema.selfcheck.mjs
 *
 * Exercises the REAL RunSchema + normalizePermissionConfig from agentIpc.ts
 * and requestApproval from approvalQueue.ts via Node typeless ESM. agentIpc.ts
 * value-imports electron + heavy main-process modules (modelAuth/subagentStore/
 * askUserUi); those are stubbed here because only the module *top-level*
 * (RunSchema + normalizePermissionConfig) is under test. The heavy exports are
 * only referenced inside registerAgentIpc/executeGoal, which never run here.
 */
import { registerHooks } from 'node:module'

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href

const STUBS = {
  electron: 'export const ipcMain = {}; export const dialog = {}; export const BrowserWindow = class BrowserWindow {};',
  './agent/modelAuth': `export const hasConfiguredPiAuth = () => false;
export const providerHasPiAuth = () => Promise.resolve(false);
export const resolveAutoModelOverride = () => undefined;
export const listRunnableChatOptions = () => Promise.resolve([]);`,
  './agent/subagent/subagentStore': 'export const cancelAllSubagents = () => {}; export const clearSubagentSession = () => {};',
  './agent/askUserUi': 'export const answerAskUser = () => {}; export const beginAskUserRunContext = () => {}; export const endAskUserRunContext = () => {}; export const setAskUserWindowGetter = () => {}; export const getCurrentAskUserSessionId = () => undefined;',
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: 'virtual://stub/' + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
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
    if (url.startsWith('virtual://stub/')) {
      const key = decodeURIComponent(url.slice('virtual://stub/'.length))
      return { format: 'module', source: STUBS[key], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { normalizePermissionConfig, RunSchema, resolveRunPath } = await import('./agentIpc.ts')
const { beginApprovalRunContext, endApprovalRunContext, requestApproval } = await import(
  './agent/approvalQueue.ts'
)

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

function deepEq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

async function run_() {
  // ── normalizePermissionConfig ──
  check(
    deepEq(normalizePermissionConfig('default'), { approval: 'ask' }),
    "normalize 'default' → ask",
  )
  check(
    deepEq(normalizePermissionConfig('full'), { approval: 'never' }),
    "normalize 'full' → never",
  )
  const obj = { approval: 'never' }
  check(normalizePermissionConfig(obj) === obj, 'normalize passes object through by identity')

  // ── RunSchema ──
  const reject = RunSchema.safeParse({ sessionId: 's', permissionMode: 'bogus' })
  check(reject.success === false, 'RunSchema rejects unknown permissionMode string')

  const legacy = RunSchema.safeParse({ sessionId: 's', permissionMode: 'full' })
  check(legacy.success === true && legacy.data.permissionMode === 'full', "RunSchema accepts legacy 'full'")

  const newObj = RunSchema.safeParse({
    sessionId: 's',
    permissionMode: { approval: 'never' },
  })
  check(
    newObj.success === true &&
      deepEq(newObj.data.permissionMode, { approval: 'never' }),
    'RunSchema accepts PermissionConfig object',
  )

  const defaulted = RunSchema.safeParse({ sessionId: 's' })
  check(
    defaulted.success === true &&
      deepEq(defaulted.data.permissionMode, { approval: 'ask' }),
    'RunSchema default is ask',
  )

  // ── resolveRunPath: sandbox on → worker; sandbox off → inproc (elevated ignored) ──
  check(resolveRunPath(false, true) === 'inproc', 'sandbox off + elevated → inproc')
  check(resolveRunPath(true, false) === 'sandboxed-worker', 'sandbox enabled → sandboxed-worker')
  check(resolveRunPath(false, false) === 'inproc', 'sandbox disabled → inproc')
  check(resolveRunPath(true, null) === 'sandboxed-worker', 'elevated unknown + sandbox → sandboxed-worker')
  check(resolveRunPath(false, null) === 'inproc', 'elevated unknown + no sandbox → inproc')

  // ── requestApproval: approval 'never' → deterministic reject, no emit ──
  const emitted = []
  beginApprovalRunContext('s', 'run-never', (e) => emitted.push(e), {
    sandbox: 'workspace-write',
    approval: 'never',
  })
  const decision = await requestApproval('run-never', {
    toolName: 'mouse.moveTo',
    args: {},
    risk: 'high',
  })
  check(decision === 'rejected', "approval 'never' → rejected")
  check(emitted.length === 0, "approval 'never' emits nothing")
  endApprovalRunContext('run-never')

  // ── requestApproval: approval 'ask' still parks + emits ──
  const emittedAsk = []
  beginApprovalRunContext('s', 'run-ask', (e) => emittedAsk.push(e), {
    sandbox: 'workspace-write',
    approval: 'ask',
  })
  let parked = true
  const p = requestApproval('run-ask', { toolName: 'mouse.moveTo', args: {}, risk: 'high' }).then(
    (d) => {
      parked = false
      return d
    },
  )
  await new Promise((r) => setTimeout(r, 20))
  check(parked === true, "approval 'ask' parks (promise pending)")
  check(emittedAsk[0]?.kind === 'approval', "approval 'ask' emits approval event")
  endApprovalRunContext('run-ask')
  const settled = await p
  check(settled === 'rejected', 'end context rejects parked ask')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run_().catch((err) => {
  console.error(err)
  process.exit(1)
})
