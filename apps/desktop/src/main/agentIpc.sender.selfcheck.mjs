#!/usr/bin/env node
/**
 * agentIpc sender selfcheck — run:
 *   node apps/desktop/src/main/agentIpc.sender.selfcheck.mjs
 *
 * Exercises the REAL isTrustedSender helper via Node typeless ESM. agentIpc.ts
 * imports extensionless relative specifiers (typecheck-clean under bundler
 * resolution) which plain node ESM cannot resolve — the resolve hook maps those
 * to `.ts` (same mechanism as stepsGate.selfcheck.mjs). The top-level `electron`
 * import is stubbed in the load hook because electron is not importable outside
 * an Electron main process; only the helper (a pure function) is exercised here.
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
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
    if (url.includes('/node_modules/electron/')) {
      return {
        format: 'module',
        source: 'export const ipcMain = {}; export const dialog = {}; export const BrowserWindow = class {};',
        shortCircuit: true,
      }
    }
    // SubagentManager.ts uses TS parameter properties (unsupported in node's
    // strip-only mode); stub its importer — agentIpc.ts only uses cancelAllSubagents.
    if (url.includes('/agent/subagent/subagentStore.ts')) {
      return {
        format: 'module',
        source: 'export function cancelAllSubagents() {}; export function clearSubagentSession(sessionId) {}',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const { isTrustedSender } = await import('./agentIpc.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// null/undefined sender or main window → reject
check(isTrustedSender(null, { id: 1 }) === false, 'null sender rejected')
check(isTrustedSender(undefined, { id: 1 }) === false, 'undefined sender rejected')
check(isTrustedSender({ id: 1 }, null) === false, 'null main window rejected')
check(isTrustedSender({ id: 1 }, undefined) === false, 'undefined main window rejected')

// WebContents path: foreign id → reject, matching id → accept
check(isTrustedSender({ id: 2 }, { id: 1 }) === false, 'foreign webContents id rejected')
check(isTrustedSender({ id: 1 }, { id: 1 }) === true, 'matching webContents id accepted')

// WebFrameMain path: top frame must equal main frame (frameTreeNodeId)
check(
  isTrustedSender(
    { top: { frameTreeNodeId: 99 } },
    { mainFrame: { frameTreeNodeId: 1 } },
  ) === false,
  'foreign top frame rejected',
)
check(
  isTrustedSender(
    { top: { frameTreeNodeId: 1 } },
    { mainFrame: { frameTreeNodeId: 1 } },
  ) === true,
  'matching top frame accepted',
)

// frame path fallback: processId+routingId
check(
  isTrustedSender(
    { top: { processId: 7, routingId: 11 } },
    { mainFrame: { processId: 7, routingId: 10 } },
  ) === false,
  'foreign processId/routingId rejected',
)
check(
  isTrustedSender(
    { top: { processId: 7, routingId: 11 } },
    { mainFrame: { processId: 7, routingId: 11 } },
  ) === true,
  'matching processId/routingId accepted',
)

// main window missing id → reject even when sender carries an id
check(isTrustedSender({ id: 1 }, {}) === false, 'main window without id rejected')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
