#!/usr/bin/env node
/**
 * agentIpc schema selfcheck — run:
 *   node apps/desktop/src/main/agentIpc.schema.selfcheck.mjs
 *
 * Exercises REAL RunSchema and resolveRunPath from agentIpc.ts.
 * Heavy main-process imports are stubbed because registration is not under test.
 */
import { registerHooks } from 'node:module'

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href

const STUBS = {
  electron: 'export const ipcMain = {}; export const dialog = {}; export const BrowserWindow = class BrowserWindow {};',
  './agent/modelAuth': `export const hasConfiguredPiAuth = () => false;
export const providerHasPiAuth = () => Promise.resolve(false);
export const resolveAutoModelOverride = () => undefined;
export const listRunnableChatOptions = () => Promise.resolve([]);`,
  './settings/store': 'export const getMainSettings = () => ({}); export const setMainSettings = () => {};',
  './agent/askUserUi': 'export const answerAskUser = () => {}; export const beginAskUserRunContext = () => {}; export const endAskUserRunContext = () => {}; export const setAskUserWindowGetter = () => {}; export const getCurrentAskUserSessionId = () => undefined;',
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: 'virtual://stub/' + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (specifier === './settings/store.ts') {
      return { url: 'virtual://stub/settings-store', shortCircuit: true }
    }
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
    }
    if (specifier === '../settings/store') {
      return { url: 'virtual://stub/settings-store', shortCircuit: true }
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
    if (url === 'virtual://stub/settings-store') {
      return { format: 'module', source: 'export const getMainSettings = () => ({}); export const setMainSettings = () => {};', shortCircuit: true }
    }
    if (url.startsWith('virtual://stub/')) {
      const key = decodeURIComponent(url.slice('virtual://stub/'.length))
      return { format: 'module', source: STUBS[key], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { RunSchema, resolveRunPath } = await import('./agentIpc.ts')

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
  // ── RunSchema ──
  const defaulted = RunSchema.safeParse({ sessionId: 's' })
  check(defaulted.success && deepEq(defaulted.data.permissionMode, { approvals: 'auto' }), 'RunSchema defaults permissionMode to auto')
  check(defaulted.success && defaulted.data.attachments.length === 0, 'RunSchema keeps attachment default')
  const skipMode = RunSchema.safeParse({ sessionId: 's', permissionMode: { approvals: 'skip' } })
  check(skipMode.success && deepEq(skipMode.data.permissionMode, { approvals: 'skip' }), 'RunSchema accepts skip permissionMode')
  check(!RunSchema.safeParse({ sessionId: 's', permissionMode: { approvals: 'unknown' } }).success, 'RunSchema rejects unknown permission approval')
  check(!RunSchema.safeParse({ sessionId: 's', permissionMode: { approval: 'skip' } }).success, 'RunSchema rejects unknown permission key shape')

  // Host-side forwarding guard: unattended callers (automation 跳过) pick their
  // mode through runAgentGoal, so the wiring must not drop the field. A source
  // grep is deliberate — registerAgentIpc never runs in this stubbed harness.
  const { readFileSync: readSrc } = await import('node:fs')
  const agentIpcSrc = readSrc(new URL('./agentIpc.ts', import.meta.url), 'utf8')
  const goalEntrySrc = readSrc(new URL('./agent/runAgentGoal.ts', import.meta.url), 'utf8')
  check(agentIpcSrc.includes('permissionMode ?? { approvals: \'auto\' }'), 'goal runner forwards the caller permission mode')
  // Assert the SET of forwarded fields, not one exact literal: the destructure has
  // grown once per feature (hiddenUserTurn in #183) and a whole-line match turns every
  // such addition into a red against a tree that is actually correct. Parse the
  // `setAgentGoalRunner(async ({ … }) =>` head and require every load-bearing name.
  const goalRunnerHead = /setAgentGoalRunner\(async \(\{\s*([^}]+?)\s*\}\)\s*=>/.exec(agentIpcSrc)
  const goalRunnerFields = new Set((goalRunnerHead?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean))
  const REQUIRED_GOAL_FIELDS = ['sessionId', 'goal', 'modelOverride', 'permissionMode', 'attachments', 'skillPaths', 'callerSlug', 'hiddenUserTurn']
  check(goalRunnerHead !== null, 'goal runner destructure found')
  check(
    REQUIRED_GOAL_FIELDS.every((f) => goalRunnerFields.has(f)),
    `goal runner forwards ${REQUIRED_GOAL_FIELDS.join(' + ')} (got ${[...goalRunnerFields].join(', ')})`,
  )
  check(goalEntrySrc.includes('permissionMode?: PermissionConfig'), 'RunAgentGoalOpts carries permissionMode')

  // ── resolveRunPath: sandbox on → worker; sandbox off → inproc (elevated ignored) ──
  check(resolveRunPath(false, true) === 'inproc', 'sandbox off + elevated → inproc')
  check(resolveRunPath(true, false) === 'sandboxed-worker', 'sandbox enabled → sandboxed-worker')
  check(resolveRunPath(false, false) === 'inproc', 'sandbox disabled → inproc')
  check(resolveRunPath(true, null) === 'sandboxed-worker', 'elevated unknown + sandbox → sandboxed-worker')
  check(resolveRunPath(false, null) === 'inproc', 'elevated unknown + no sandbox → inproc')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run_().catch((err) => {
  console.error(err)
  process.exit(1)
})
