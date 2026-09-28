#!/usr/bin/env node
/**
 * Restricted-spawn argv plumbing — run:
 *   node apps/desktop/src/main/agent/sandbox/spawnSandboxedWorker.args.selfcheck.mjs
 *
 * Exercises quoteWinArg / buildRestrictedCmdLine / buildWorkerEnv via Node
 * typeless ESM. koffi and electron are stubbed (same pattern as
 * winToken.flags.selfcheck.mjs).
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      context.parentURL?.includes('/apps/desktop/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.includes('/node_modules/koffi/')) {
      return {
        format: 'module',
        source: `
          const stub = new Proxy(function () {}, {
            get(_target, prop) {
              if (prop === 'decode') return { string16: () => '' }
              return function () { return {} }
            },
            apply() { return {} }
          })
          export default stub
        `,
        shortCircuit: true,
      }
    }
    if (url.includes('/node_modules/electron/')) {
      return {
        format: 'module',
        source:
          'export const app = {};\n' +
          'export const ipcMain = {};\n' +
          'export const dialog = {};\n' +
          'export const BrowserWindow = class {};',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const { quoteWinArg, buildRestrictedCmdLine } = await import('./winToken.ts')
const { stdinSupportsDrain } = await import('./sandboxStdin.ts')
const { buildWorkerEnv } = await import('./spawnSandboxedWorker.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const exec = 'C:\\\\App\\\\electron.exe'
const script = 'C:\\\\App\\\\rpcToolsExt.js'

check(quoteWinArg('rpc') === '"rpc"', 'quoteWinArg wraps a simple token')
check(quoteWinArg('a b') === '"a b"', 'quoteWinArg wraps spaces')
check(quoteWinArg('say "hi"') === '"say \\"hi\\""', 'quoteWinArg doubles-escapes inner quotes')

check(
  buildRestrictedCmdLine(exec, script) === `"${exec}" "${script}"`,
  'empty args === "exec" "script"',
)
check(
  buildRestrictedCmdLine(exec, script, []) === `"${exec}" "${script}"`,
  'explicit [] args === "exec" "script"',
)

const withRpc = buildRestrictedCmdLine(exec, script, ['--mode', 'rpc', '-ne'])
check(withRpc.includes('"--mode"'), 'cmdLine contains quoted --mode')
check(withRpc.includes('"rpc"'), 'cmdLine contains quoted rpc')
check(withRpc.includes('"-ne"'), 'cmdLine contains quoted -ne')
check(
  withRpc === `"${exec}" "${script}" "--mode" "rpc" "-ne"`,
  'cmdLine token order exec script --mode rpc -ne',
)

// ── env allowlist: the worker self-test reads FATIAO_TOKEN_DENY_ADMIN from its
// own env (agentWorker → verifyTokenHardening → denyAdminEnabled), so the flag
// must survive the allowlist or the opt-in Administrators assertion goes inert.
const prevDenyAdmin = process.env.FATIAO_TOKEN_DENY_ADMIN
process.env.FATIAO_TOKEN_DENY_ADMIN = '1'
check(
  buildWorkerEnv({}).FATIAO_TOKEN_DENY_ADMIN === '1',
  'buildWorkerEnv forwards FATIAO_TOKEN_DENY_ADMIN to the worker',
)
if (prevDenyAdmin === undefined) delete process.env.FATIAO_TOKEN_DENY_ADMIN
else process.env.FATIAO_TOKEN_DENY_ADMIN = prevDenyAdmin
check(
  buildWorkerEnv({}).FATIAO_TOKEN_DENY_ADMIN === prevDenyAdmin,
  'buildWorkerEnv does not invent FATIAO_TOKEN_DENY_ADMIN when unset',
)
check(
  buildWorkerEnv({ FATIAO_TOKEN_DENY_ADMIN: '0' }).FATIAO_TOKEN_DENY_ADMIN === '0',
  'buildWorkerEnv lets envExtra override the allowlisted value',
)

// stdin contract: the write path must feature-detect, not assume a stream.
const streamLike = { write: () => true, once: () => {}, removeListener: () => {} }
check(stdinSupportsDrain(streamLike), 'stdinSupportsDrain: stream-backed handle (POSIX adapter) is supported')
check(
  !stdinSupportsDrain({ write: () => true }),
  'stdinSupportsDrain: write-only handle (restricted adapter) is not — no drain wait',
)
check(!stdinSupportsDrain(undefined) && !stdinSupportsDrain(null), 'stdinSupportsDrain: missing handle is not supported')
check(
  !stdinSupportsDrain({ write: () => true, once: () => {} }),
  'stdinSupportsDrain: half-populated handle (once without removeListener) is not supported',
)

if (failed) {
  console.error(`spawnSandboxedWorker.args.selfcheck FAILED (${failed})`)
  process.exit(1)
}
console.log('spawnSandboxedWorker.args.selfcheck PASSED')
