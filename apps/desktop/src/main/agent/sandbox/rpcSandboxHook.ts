/**
 * Preload for a sandboxed pi RPC child (`NODE_OPTIONS=--require <this>`).
 *
 * Env missing / invalid JSON → no-op (safe to load in tests).
 * Fail-closed is a **host** check (slice 4): sandbox on + this js missing → do not spawn.
 * Never set NODE_OPTIONS on Electron main.
 *
 * JS patches (fsJail / networkLock) do NOT inherit to bash grandchildren.
 * OS low-IL + restricted token is the real backstop.
 */
import { installFsJail, uninstallFsJail } from './fsJail'
import { installNetworkLock, uninstallNetworkLock } from './networkLock'

export type RpcSandboxHookResult = { network: boolean; fs: boolean }

function parseJsonStringArray(raw: string | undefined): string[] | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as unknown
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return null
    return v
  } catch {
    return null
  }
}

export function applyRpcSandboxHookFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): RpcSandboxHookResult {
  const result: RpcSandboxHookResult = { network: false, fs: false }

  const portRaw = env['FATIAO_PROXY_PORT']
  const port = portRaw ? Number(portRaw) : NaN
  const allowlist = parseJsonStringArray(env['FATIAO_NETWORK_ALLOWLIST'])
  if (Number.isFinite(port) && port > 0 && allowlist && allowlist.length > 0) {
    result.network = installNetworkLock({ allowlist, proxyPort: port })
  }

  if (env['FATIAO_SANDBOX_HARDENING'] !== '0') {
    const roots = parseJsonStringArray(env['FATIAO_FS_ROOTS'])
    if (roots && roots.length > 0) {
      result.fs = installFsJail(roots)
    }
  }

  return result
}

/** Test seam — restore patches so selfcheck can re-run. */
export function resetRpcSandboxHook(): void {
  uninstallFsJail()
  uninstallNetworkLock()
}

// --require preload: only auto-apply when host actually set the env.
if (process.env['FATIAO_PROXY_PORT'] || process.env['FATIAO_FS_ROOTS']) {
  applyRpcSandboxHookFromEnv()
}
