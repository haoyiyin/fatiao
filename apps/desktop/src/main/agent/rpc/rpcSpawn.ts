/**
 * Slice 4 — spawn + bridge + egress for the pi RPC child, extracted from
 * rpcHost.ts. rpcHost.ts keeps the run loop (attachAndRun); this file owns
 * everything required to stand the child up (and tear the resources down).
 *
 * sandbox:true wraps the child with Fatiao OS isolation: rpcSandboxHook
 * preload (fail-closed), egress proxy allowlist, low-IL labels on win32,
 * restricted-token spawn + job object. sandbox:false is the plain spawn path
 * with full host env. Both child shapes are normalized to RpcChildIo.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolvePiCliPath, resolvePiEntry } from './hostBridge'
import { resolveLlmConfig } from '../llmConfig'
import { agentDir } from '../agentPaths'
import { resolvePiSessionDir } from '../piSessionStore'
import { getMainSettings } from '../../settings/store'
import { resolveEnabledSkillPaths } from '../../skillsStore'
import { listEnabledPluginProviders } from '../../pluginsStore'
import { assertPluginProviderUrl, interpolateProviderBaseUrl } from '../../pluginProviders'
import { getModelAuthRuntime, syncCustomModelsToModelsJson } from '../modelAuth'
import { resolveWorkerScriptPath, spawnSandboxedWorker, type SandboxChild } from '../sandbox/spawnSandboxedWorker'
import { startEgressProxy, type EgressProxyHandle } from '../sandbox/egressProxy'
import { applyLowIntegrityLabel } from '../sandbox/hostRunner'
import { startRpcToolBridge, type RpcBridgeBindRun } from './rpcToolBridge'

export type RpcCatalog = 'parent' | 'child'

export type SpawnRpcChildOpts = {
  sessionId: string
  /** Tool-bridge + circuit-breaker + approval runId. Children pass the PARENT runId. */
  runId: string
  /** Job name + private tmp. Defaults to runId. Children pass `sub_<id>`. */
  wrapRunId?: string
  cwd: string
  sandbox: boolean
  catalog?: RpcCatalog // default 'parent' (behavior-identical to today)
  dataRoot: string
  kbs?: Array<{ id: string; name: string }>
  modelOverride?: { providerId: string; modelId: string }
  onEvent: (e: unknown) => void
  signal: AbortSignal
}

/** Minimal child IO surface — implemented by both ChildProcess and SandboxChild. */
export type RpcChildIo = {
  writeStdin: (s: string) => boolean
  onStdout: (cb: (buf: Buffer) => void) => void
  onStderr: (cb: (buf: Buffer) => void) => void
  onError: (cb: (err: Error) => void) => void
  onExit: (cb: (code: number | null, signal: string | null) => void) => void
  offStdout: (cb: (buf: Buffer) => void) => void
  offStderr: (cb: (buf: Buffer) => void) => void
  offError: (cb: (err: Error) => void) => void
  offExit: (cb: (code: number | null, signal: string | null) => void) => void
  kill: () => void
  endStdin: () => void
  destroyStreams: () => void
  isStdinWritable: () => boolean
}

export type SpawnedRpcChild = {
  io: RpcChildIo
  isExited: () => boolean
  killFinal?: () => void
  waitToolsReady?: (ms?: number) => Promise<void>
  /** Rebinds the live tool bridge for a later run on the same child. */
  bindRun?: RpcBridgeBindRun
  disposeSpawn: () => void
}

/** Unsandboxed node ChildProcess → RpcChildIo (stdio pipes are non-null). */
export function adaptChildProcessIo(child: ChildProcess): RpcChildIo {
  // EPIPE after child death — exit handler owns outcome
  child.stdin?.on('error', () => {})
  return {
    writeStdin: (s: string) => child.stdin!.write(s),
    onStdout: (cb) => child.stdout!.on('data', cb),
    onStderr: (cb) => child.stderr!.on('data', cb),
    onError: (cb) => child.on('error', cb),
    onExit: (cb) => child.on('exit', cb),
    offStdout: (cb) => child.stdout!.off('data', cb),
    offStderr: (cb) => child.stderr!.off('data', cb),
    offError: (cb) => child.off('error', cb),
    offExit: (cb) => child.off('exit', cb),
    kill: () => {
      child.kill('SIGTERM')
    },
    endStdin: () => {
      child.stdin!.end()
    },
    destroyStreams: () => {
      child.stdout!.destroy()
      child.stderr!.destroy()
    },
    isStdinWritable: () => child.stdin!.writable,
  }
}

/** Sandboxed worker (restricted token or plain spawn) → RpcChildIo. */
export function adaptSandboxChildIo(child: SandboxChild): RpcChildIo {
  return {
    writeStdin: (s: string) => child.stdin.write(s),
    onStdout: (cb) => child.stdout.on('data', cb),
    onStderr: (cb) => child.stderr?.on('data', cb),
    onError: (cb) => child.onError(cb),
    onExit: (cb) => child.onExit(cb),
    // Sandbox streams are NodeJS.ReadableStream in type but real EventEmitters
    // at runtime (PassThrough) — cast through the shared interface.
    offStdout: (cb) => (child.stdout as unknown as NodeJS.EventEmitter).off('data', cb),
    offStderr: (cb) =>
      child.stderr ? (child.stderr as unknown as NodeJS.EventEmitter).off('data', cb) : undefined,
    offError: (cb) => child.offError(cb),
    offExit: (cb) => child.offExit(cb),
    kill: () => {
      child.kill()
    },
    // stdin/streams are owned by the child handle — dispose() tears them down
    endStdin: () => {},
    destroyStreams: () => {},
    isStdinWritable: () => !child.exited(),
  }
}

/** Shared argv for both spawn arms: tools ext + per-dir skills, extensions off. */
function rpcCliFlags(toolsExtJs: string, skillDirs: string[]): string[] {
  return ['-ne', '-e', toolsExtJs, '--no-skills', ...skillDirs.flatMap((d) => ['--skill', d])]
}

/**
 * Spawn one pi RPC child over first-class JSONL. cli.js is the canonical
 * entry (needs `--mode rpc`); rpc-entry.js already injects the flag and
 * would duplicate it.
 *
 * sandbox:true (win32 agentSandbox or elevated main): rpcSandboxHook preload
 * fail-closed, egress proxy allowlist, win32 low-IL labels, restricted-token
 * spawn + job object. sandbox:false: plain spawn with full host env.
 */
export async function spawnRpcChild(opts: SpawnRpcChildOpts): Promise<
  { ok: true; child: SpawnedRpcChild } | { ok: false; message: string }
> {
  const cliPath = resolvePiCliPath() ?? resolvePiEntry()
  if (!cliPath) {
    return {
      ok: false,
      message: 'pi rpc entry not found — is @earendil-works/pi-coding-agent installed? Run `pnpm install` and retry.',
    }
  }
  if (opts.signal.aborted) return { ok: false, message: 'aborted before spawn' }

  // Custom models live only in settings.json; sync them into agent/models.json
  // so the fresh RPC child (registerProvider only in main process) can resolve
  // custom_* providers. Best-effort: fail-open if file is locked.
  try {
    syncCustomModelsToModelsJson(opts.dataRoot)
  } catch {
    /* fail-open — set_model will surface Model not found if sync missed */
  }

  // Slice 5 — desktop tools extension (`pi -e rpcToolsExt.js`). Fail-closed:
  // without the compiled extension the child would silently lose every Fatiao
  // desktop tool — refuse to run instead.
  let toolsExtJs: string
  try {
    toolsExtJs = resolveWorkerScriptPath('rpcToolsExt.js')
    if (!existsSync(toolsExtJs)) throw new Error('not on disk')
  } catch {
    return { ok: false, message: 'rpc tools extension missing' }
  }

  // D5 host isolation: PI_CODING_AGENT_DIR → Fatiao agent dir (auth/models/
  // tools) instead of ~/.pi/agent; sessions dir derives from it. cwd pins the
  // encoded cwd so pi-sessions land under the right project bucket.
  // ELECTRON_RUN_AS_NODE makes process.execPath (electron.exe) behave as node.
  const isRpcEntry = cliPath.includes('rpc-entry')
  const wrapRunId = opts.wrapRunId ?? opts.runId

  let io: RpcChildIo
  let isExited: () => boolean
  let killFinal: (() => void) | undefined
  let sandboxCleanup: (() => void) | undefined
  let egressHandle: EgressProxyHandle | undefined
  let bridge:
    | {
        port: number
        close: () => void
        waitToolsReady: (ms?: number) => Promise<void>
        bindRun: RpcBridgeBindRun
      }
    | undefined
  const closeEgress = (): void => {
    if (!egressHandle) return
    const h = egressHandle
    egressHandle = undefined
    h.close().catch(() => {
      /* proxy teardown is best-effort */
    })
  }
  const closeBridge = (): void => {
    if (!bridge) return
    const b = bridge
    bridge = undefined
    b.close()
  }

  try {
    // Host-only settings + enabled skill dirs (same set for both spawn arms).
    const settings = getMainSettings()
    const skillDirs = resolveEnabledSkillPaths(opts.dataRoot)

    // ── 0. Slice 5: loopback tool bridge for `-e` rpcToolsExt ──
    // Host listens on 127.0.0.1 ephemeral port; the child connects after
    // spawn. tool_call/tool_result frames travel over this socket only —
    // never over the RPC stdout JSONL channel pi owns.
    try {
      bridge = await startRpcToolBridge({
        sessionId: opts.sessionId,
        runId: opts.runId,
        dataRoot: opts.dataRoot,
        onEvent: (e) => opts.onEvent(e),
        signal: opts.signal,
        catalog: opts.catalog ?? 'parent',
        includeMemory: settings.agentMemory !== false,
        includeHarness: settings.agentSelfImprove !== false,
      })
    } catch (err) {
      return {
        ok: false,
        message: `rpc tool bridge failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }

    if (opts.sandbox === true) {
      // ── 1. Fail-closed hook: sandbox without the preload must not spawn ──
      let hookJs: string
      try {
        hookJs = resolveWorkerScriptPath('rpcSandboxHook.js')
        if (!existsSync(hookJs)) throw new Error(`hook not on disk: ${hookJs}`)
      } catch {
        closeBridge()
        return { ok: false, message: 'sandbox hook missing' }
      }

      const llm = resolveLlmConfig({ dataRoot: opts.dataRoot, override: opts.modelOverride })
      const agentDirPath = agentDir(opts.dataRoot)
      const piSessionDir = resolvePiSessionDir(opts.cwd)
      const customSkillsDir = join(agentDirPath, 'skills', 'custom')

      // ── 2. Egress lock (policy copied from hostRunner; fail-closed) ──
      let proxyPort: number | undefined
      let networkAllowlist: string[] | undefined
      try {
        if (getMainSettings().sandboxNetwork !== 'open') {
          const hosts = new Set<string>(['localhost:443', '127.0.0.1:443'])
          const addHost = (baseUrl: string): void => {
            try {
              const u = new URL(baseUrl)
              const port = u.port || (u.protocol === 'http:' ? '80' : '443')
              hosts.add(`${u.hostname}:${port}`)
            } catch {
              /* ignore */
            }
          }
          try {
            const rt = await getModelAuthRuntime()
            for (const p of rt.getProviders()) {
              if (p.baseUrl) addHost(p.baseUrl)
            }
          } catch {
            // modelAuth not ready — catalog hosts unknown, defaults below still apply
          }
          for (const m of getMainSettings().customModels ?? []) {
            if (m.baseUrl) addHost(m.baseUrl)
          }
          try {
            for (const row of listEnabledPluginProviders(opts.dataRoot)) {
              const urlR = interpolateProviderBaseUrl(row.provider.baseUrl, row.config)
              if (!urlR.ok) continue
              const safe = assertPluginProviderUrl(urlR.baseUrl)
              if (!safe.ok) continue
              addHost(safe.url.href)
            }
          } catch {
            /* plugins store not ready */
          }
          // Known provider default endpoints (no baseUrl on the provider ⇒ built-in host)
          const defaults: Record<string, string> = {
            openai: 'api.openai.com:443',
            deepseek: 'api.deepseek.com:443',
            anthropic: 'api.anthropic.com:443',
            gemini: 'generativelanguage.googleapis.com:443',
            xai: 'api.x.ai:443',
            openrouter: 'openrouter.ai:443',
          }
          const key =
            llm.provider.startsWith('custom_') || llm.provider.startsWith('plugin_')
              ? ''
              : llm.provider
          if (key && defaults[key]) hosts.add(defaults[key])
          networkAllowlist = [...hosts]
          egressHandle = await startEgressProxy(networkAllowlist, opts.dataRoot)
          proxyPort = egressHandle.port
        }
      } catch (err) {
        // Lock failure is a hard error — do NOT silently continue with lock off.
        closeEgress()
        closeBridge()
        return {
          ok: false,
          message: `sandbox egress proxy failed: ${err instanceof Error ? err.message : String(err)}`,
        }
      }

      // spawnSandboxedWorker creates this same private tmp path before spawn.
      const privateTmp = join(tmpdir(), `fatiao-sandbox-${wrapRunId}`)
      mkdirSync(privateTmp, { recursive: true })

      // ── 3. win32: low-IL labels (policy copied from hostRunner) ──
      if (process.platform === 'win32') {
        mkdirSync(piSessionDir, { recursive: true })
        mkdirSync(customSkillsDir, { recursive: true })
        const evolutionSkillsDir = join(agentDirPath, 'evolution', 'skills')
        mkdirSync(evolutionSkillsDir, { recursive: true })
        // pi JSONL lives under PI_CODING_AGENT_DIR/sessions (encoded cwd).
        // Existing Medium-IL dirs deny Low-IL writes (EPERM) unless labeled /T.
        const agentSessionsDir = join(agentDirPath, 'sessions')
        const memoryDir = join(agentDirPath, 'memory')
        const harnessDir = join(agentDirPath, 'harness')
        mkdirSync(agentSessionsDir, { recursive: true })
        mkdirSync(memoryDir, { recursive: true })
        mkdirSync(harnessDir, { recursive: true })
        for (const dir of [agentDirPath, evolutionSkillsDir, customSkillsDir, opts.cwd, piSessionDir, privateTmp, agentSessionsDir, memoryDir, harnessDir]) {
          await applyLowIntegrityLabel(opts.dataRoot, dir)
        }
      }

      // ── 4. Allowlisted env for the worker — NOT full process.env ──
      const envExtra: Record<string, string> = {
        ELECTRON_RUN_AS_NODE: '1',
        PI_CODING_AGENT_DIR: agentDirPath,
        FATIAO_DATA_ROOT: opts.dataRoot,
        FATIAO_LLM_PROVIDER: llm.provider,
        FATIAO_LLM_MODEL: llm.model,
        ...(llm.apiKey && !llm.provider.startsWith('custom_') && !llm.provider.startsWith('plugin_')
          ? { FATIAO_LLM_API_KEY: llm.apiKey }
          : {}),
        FATIAO_SANDBOX_HARDENING: getMainSettings().sandboxHardening === false ? '0' : '1',
        FATIAO_FS_ROOTS: JSON.stringify([
          opts.cwd,
          piSessionDir,
          agentDirPath,
          join(agentDirPath, 'memory'),
          join(agentDirPath, 'harness'),
          join(agentDirPath, 'skills'),
          customSkillsDir,
          join(agentDirPath, 'evolution', 'skills'),
          privateTmp,
        ]),
        FATIAO_RPC_CATALOG: opts.catalog ?? 'parent',
        FATIAO_AGENT_MEMORY: settings.agentMemory !== false ? '1' : '0',
        FATIAO_AGENT_SELF_IMPROVE: settings.agentSelfImprove !== false ? '1' : '0',
        FATIAO_RPC_KBS: JSON.stringify(opts.kbs ?? []),
        // Prefer a hook path without spaces (out/main/rpcSandboxHook.js).
        // Env block is not argv — do NOT nest extra quotes inside the value.
        NODE_OPTIONS: `--require=${hookJs}`,
      }
      if (proxyPort !== undefined) envExtra['FATIAO_PROXY_PORT'] = String(proxyPort)
      if (networkAllowlist) envExtra['FATIAO_NETWORK_ALLOWLIST'] = JSON.stringify(networkAllowlist)
      envExtra['FATIAO_TOOL_BRIDGE_PORT'] = String(bridge.port)

      const spawned = spawnSandboxedWorker({
        workerPath: cliPath,
        args: isRpcEntry ? rpcCliFlags(toolsExtJs, skillDirs) : ['--mode', 'rpc', ...rpcCliFlags(toolsExtJs, skillDirs)],
        envExtra,
        runId: wrapRunId,
        cwd: opts.cwd,
      })
      if (!spawned.ok) {
        closeEgress()
        closeBridge()
        return { ok: false, message: spawned.message }
      }
      sandboxCleanup = spawned.cleanup
      io = adaptSandboxChildIo(spawned.child)
      isExited = () => spawned.child.exited()
    } else {
      // Unsandboxed slice 3 path: full host env + PI_CODING_AGENT_DIR +
      // slice-5 tool bridge. FATIAO_DATA_ROOT set so the child's piTools
      // consumers (plugin instance tools) resolve the same dataRoot.
      const argv = isRpcEntry
        ? [cliPath, ...rpcCliFlags(toolsExtJs, skillDirs)]
        : [cliPath, '--mode', 'rpc', ...rpcCliFlags(toolsExtJs, skillDirs)]
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PI_CODING_AGENT_DIR: agentDir(opts.dataRoot),
        FATIAO_DATA_ROOT: opts.dataRoot,
        FATIAO_TOOL_BRIDGE_PORT: String(bridge.port),
        FATIAO_RPC_CATALOG: opts.catalog ?? 'parent',
        FATIAO_AGENT_MEMORY: settings.agentMemory !== false ? '1' : '0',
        FATIAO_AGENT_SELF_IMPROVE: settings.agentSelfImprove !== false ? '1' : '0',
        FATIAO_RPC_KBS: JSON.stringify(opts.kbs ?? []),
      }
      // Do not inherit main NODE_OPTIONS (inspect / foreign --require).
      delete childEnv.NODE_OPTIONS
      const child = spawn(process.execPath, argv, {
        cwd: opts.cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      io = adaptChildProcessIo(child)
      isExited = () => child.exitCode !== null || child.signalCode !== null
      killFinal = () => {
        child.kill('SIGKILL')
      }
    }
  } catch (err) {
    closeEgress()
    closeBridge()
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }

  return {
    ok: true,
    child: {
      io,
      isExited,
      killFinal,
      waitToolsReady: bridge?.waitToolsReady,
      bindRun: bridge?.bindRun,
      disposeSpawn: () => {
        sandboxCleanup?.()
        io.endStdin()
        io.destroyStreams()
        closeEgress()
        closeBridge()
      },
    },
  }
}

/**
 * SIGTERM → grace (exit polling) → second kill. On win32 SIGTERM is
 * TerminateProcess; the sandboxed child kill() is already a hard terminate.
 * killFinal overrides the second-stage kill for the unsandboxed ChildProcess
 * (SIGKILL, matching the pre-adapter teardown).
 */
export async function terminateIo(
  io: RpcChildIo,
  graceMs: number,
  isExited: () => boolean,
  killFinal?: () => void,
): Promise<void> {
  if (isExited()) return
  try {
    io.kill()
  } catch {
    /* already gone */
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline && !isExited()) {
    await new Promise((r) => setTimeout(r, 50))
  }
  if (!isExited()) {
    try {
      ;(killFinal ?? io.kill)()
    } catch {
      /* already gone */
    }
  }
}
