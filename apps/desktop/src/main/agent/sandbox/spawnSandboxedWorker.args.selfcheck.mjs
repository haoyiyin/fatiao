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

// ── idle-compaction knobs (issue #202): the sandbox worker is the DEFAULT seat,
// so a lever missing from this allowlist silently applies to the in-process seat
// only — the operator flips it, nothing changes, and it reads like the feature is
// broken. Assert both names survive, and that an unset one stays absent (the
// worker's own `idleCompactDelayMs()` default must win then).
for (const envName of ['FATIAO_IDLE_COMPACT_MS', 'FATIAO_IDLE_COMPACT_THRESHOLD']) {
  const previous = process.env[envName]
  process.env[envName] = '4242'
  check(
    buildWorkerEnv({})[envName] === '4242',
    `buildWorkerEnv forwards ${envName} to the worker (sandbox is the default seat)`,
  )
  delete process.env[envName]
  check(
    buildWorkerEnv({})[envName] === undefined,
    `buildWorkerEnv does not invent ${envName} when unset`,
  )
  if (previous === undefined) delete process.env[envName]
  else process.env[envName] = previous
}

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

// ── provisioned-node forwarding (workspace/nodeProvision.ts, Lane A) ──
const prevNodePath = process.env.FATIAO_NODE_PATH
const prevNpmPath = process.env.FATIAO_NPM_PATH
const prevPath = process.env.PATH
process.env.FATIAO_NODE_PATH = 'C:\\UD\\toolchain\\node\\node.exe'
process.env.FATIAO_NPM_PATH = 'C:\\UD\\toolchain\\node\\npm.cmd'
process.env.PATH = '/usr/bin:/bin'
{
  const e = buildWorkerEnv({})
  check(e.FATIAO_NODE_PATH === 'C:\\UD\\toolchain\\node\\node.exe', 'buildWorkerEnv forwards FATIAO_NODE_PATH')
  check(e.FATIAO_NPM_PATH === 'C:\\UD\\toolchain\\node\\npm.cmd', 'buildWorkerEnv forwards FATIAO_NPM_PATH')
  const dir = 'C:\\UD\\toolchain\\node'
  check(
    typeof e.PATH === 'string' && e.PATH.split(';').includes(dir) && e.PATH.startsWith(dir),
    'buildWorkerEnv prepends provisioned node dir to PATH once',
  )
  const count = e.PATH.split(';').filter((x) => x === dir).length
  check(count === 1, 'buildWorkerEnv does not duplicate the node dir on PATH')
}
// already-leading dir is not duplicated
process.env.PATH = 'C:\\UD\\toolchain\\node;/usr/bin'
{
  const e = buildWorkerEnv({})
  const count = e.PATH.split(';').filter((x) => x === 'C:\\UD\\toolchain\\node').length
  check(count === 1, 'buildWorkerEnv keeps an already-leading node dir single')
}
// unset → no invention, PATH untouched
delete process.env.FATIAO_NODE_PATH
delete process.env.FATIAO_NPM_PATH
process.env.PATH = '/usr/bin:/bin'
{
  const e = buildWorkerEnv({})
  check(e.FATIAO_NODE_PATH === undefined, 'buildWorkerEnv does not invent FATIAO_NODE_PATH when unset')
  check(e.PATH === '/usr/bin:/bin', 'buildWorkerEnv leaves PATH alone without a provisioned node')
}
// envExtra override wins
{
  const e = buildWorkerEnv({ FATIAO_NODE_PATH: '/custom/node' })
  check(e.FATIAO_NODE_PATH === '/custom/node', 'buildWorkerEnv lets envExtra override FATIAO_NODE_PATH')
}
if (prevNodePath === undefined) delete process.env.FATIAO_NODE_PATH
else process.env.FATIAO_NODE_PATH = prevNodePath
if (prevNpmPath === undefined) delete process.env.FATIAO_NPM_PATH
else process.env.FATIAO_NPM_PATH = prevNpmPath
if (prevPath === undefined) delete process.env.PATH
else process.env.PATH = prevPath

// ── UI locale forwarding (W3-A shell-floor). Worker cannot import tray.ts. ──
const prevUiLocale = process.env.FATIAO_UI_LOCALE
process.env.FATIAO_UI_LOCALE = 'en'
check(buildWorkerEnv({}).FATIAO_UI_LOCALE === 'en', 'buildWorkerEnv forwards FATIAO_UI_LOCALE')
delete process.env.FATIAO_UI_LOCALE
check(buildWorkerEnv({}).FATIAO_UI_LOCALE === undefined, 'buildWorkerEnv does not invent FATIAO_UI_LOCALE when unset')
check(buildWorkerEnv({ FATIAO_UI_LOCALE: 'zh-CN' }).FATIAO_UI_LOCALE === 'zh-CN', 'buildWorkerEnv lets envExtra override FATIAO_UI_LOCALE')
if (prevUiLocale === undefined) delete process.env.FATIAO_UI_LOCALE
else process.env.FATIAO_UI_LOCALE = prevUiLocale

if (failed) {
  console.error(`spawnSandboxedWorker.args.selfcheck FAILED (${failed})`)
  process.exit(1)
}
console.log('spawnSandboxedWorker.args.selfcheck PASSED')
