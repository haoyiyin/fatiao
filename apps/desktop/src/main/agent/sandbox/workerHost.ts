import { join } from 'path'
import { homedir, tmpdir } from 'os'
import { mkdirSync, readdirSync, statSync } from 'fs'
import * as readline from 'readline'
import { app } from 'electron'
import { resolveLlmConfig } from '../llmConfig'
import { ensureCustomProvidersRegistered, getModelAuthRuntime } from '../modelAuth'
import { getTool } from '../../tools/registry'
import { fromApiToolName, listBridgedToolNames } from '../piTools'
import { isPluginInstanceTool } from '../bridgePolicy'
import { clearRun } from '../toolCircuitBreaker'
import { parametersForRegistry } from '../toolTypebox'
import { appendDiag } from '../agentDiag'
import type { AgentEvent } from '../types'
import { classifyAgentError } from '../agentErrors'
import type { PermissionConfig } from '@fatiao/shared'
import type { HostToWorker } from './protocol'
import { encode, parseLine } from './protocol'
import { mapSandboxError } from './sandboxErrors'
import { spawnSandboxedWorker, resolveWorkerScriptPath, type SandboxChild } from './spawnSandboxedWorker'
import { startEgressProxy } from './egressProxy'
import { applyLowIntegrityLabel, handleHostToolCall } from './hostRunner'
import { resolveSessionCwd } from '../../session/store'
import { getMainSettings } from '../../settings/store'
import { listEnabledPluginProviders } from '../../pluginsStore'
import { assertPluginProviderUrl, interpolateProviderBaseUrl } from '../../pluginProviders'
import { resolvePiSessionDir } from '../piSessionStore'
import { getTodoState, setTodoState } from '../todo/todoStore'
import { importSessionCwdFile } from '../../artifact/tools'
import { getPluginToolDef, getPluginToolSchema } from '../../pluginRuntime'

const WATCH_SKIP = new Set(['pi-sessions', 'pi-subagents', 'node_modules', '.git'])

// 交付物 = 会话目录顶层文件；子目录 = 中间产物，不出卡。
// 2s 轮询 diff（fs.watch 在此项目类型解析异常；轮询无递归/编码问题）。
function snapshotTopLevel(sessionCwd: string): Map<string, { mtimeMs: number; size: number }> {
  const out = new Map<string, { mtimeMs: number; size: number }>()
  let ents
  try {
    ents = readdirSync(sessionCwd, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of ents) {
    if (e.name.startsWith('.') || WATCH_SKIP.has(e.name)) continue
    if (!e.isFile()) continue
    try {
      const st = statSync(join(sessionCwd, e.name))
      out.set(e.name, { mtimeMs: st.mtimeMs, size: st.size })
    } catch {
      /* skip */
    }
  }
  return out
}

function resolveDataRoot(dataRoot?: string): string {
  if (dataRoot) return dataRoot
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

// ── Worker pool (15a): one live agentWorker per sessionId ────────────────────
// Sequential agent:run on the same sessionId reuses the OS process when the
// identity below matches; every start still creates a fresh AgentSession inside
// the worker (session reuse is 15b). Idle workers die after POOL_IDLE_MS.

export type RunSandboxedWorkerOpts = {
  sessionId: string
  runId: string
  signal: AbortSignal
  onEvent: (e: AgentEvent) => void
  dataRoot?: string
  modelOverride?: { providerId: string; modelId: string }
  permissionMode?: PermissionConfig | 'default' | 'full'
  editLastUser?: boolean
  kbs?: Array<{ id: string; name: string }>
}

interface RunContext {
  sessionId: string
  runId: string
  dr: string
  signal: AbortSignal
  onEvent: (e: AgentEvent) => void
  settled: boolean
  /** Start message written (immediately on reuse; on 'ready' for fresh spawns). */
  started: boolean
  sendStart: () => void
  finalize: (ok: boolean, message: string, fatiaoCode?: string) => void
  abortTimer: ReturnType<typeof setTimeout> | null
  cwdPoller: ReturnType<typeof setInterval> | null
  resolve: (r: { ok: boolean; message: string; fatiaoCode?: string }) => void
}

interface PoolEntry {
  sessionId: string
  dr: string
  child: SandboxChild
  rl: readline.Interface
  spawnCleanup: () => void
  egressHandle: { port: number; close: () => Promise<void> } | undefined
  proxyPort: number | undefined
  networkAllowlist: string[] | undefined
  privateTmp: string
  identity: string
  inUse: boolean
  idleTimer: ReturnType<typeof setTimeout> | null
  run: RunContext | null
  lastStderr: string[]
  lastStderrBytes: number
}

const workerPool = new Map<string, PoolEntry>()

const POOL_IDLE_MS = 8 * 60 * 1000

async function startSandboxEgress(
  dr: string,
  llm: ReturnType<typeof resolveLlmConfig>,
): Promise<{
  egressHandle: { port: number; close: () => Promise<void> } | undefined
  proxyPort: number | undefined
  networkAllowlist: string[] | undefined
}> {
  if (getMainSettings().sandboxNetwork === 'open') {
    return { egressHandle: undefined, proxyPort: undefined, networkAllowlist: undefined }
  }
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
    /* catalog hosts unknown */
  }
  for (const m of getMainSettings().customModels ?? []) {
    if (m.baseUrl) addHost(m.baseUrl)
  }
  try {
    for (const row of listEnabledPluginProviders(dr)) {
      const urlR = interpolateProviderBaseUrl(row.provider.baseUrl, row.config)
      if (!urlR.ok) continue
      const safe = assertPluginProviderUrl(urlR.baseUrl)
      if (!safe.ok) continue
      addHost(safe.url.href)
    }
  } catch {
    /* plugins store not ready */
  }
  const defaults: Record<string, string> = {
    openai: 'api.openai.com:443',
    deepseek: 'api.deepseek.com:443',
    anthropic: 'api.anthropic.com:443',
    gemini: 'generativelanguage.googleapis.com:443',
    xai: 'api.x.ai:443',
    openrouter: 'openrouter.ai:443',
  }
  const key =
    llm.provider.startsWith('custom_') || llm.provider.startsWith('plugin_') ? '' : llm.provider
  if (key && defaults[key]) hosts.add(defaults[key])
  const networkAllowlist = [...hosts]
  const egressHandle = await startEgressProxy(networkAllowlist, dr)
  return { egressHandle, proxyPort: egressHandle.port, networkAllowlist }
}

async function computeWorkerIdentity(dr: string, opts: RunSandboxedWorkerOpts): Promise<string> {
  let enabledSkillPaths: string[] = []
  try {
    const { resolveEnabledSkillPaths } = await import('../../skillsStore')
    enabledSkillPaths = resolveEnabledSkillPaths(dr)
  } catch {
    // skills store unavailable — treat as no enabled skills
  }
  let agentMemory = true
  let agentSelfImprove = true
  try {
    agentMemory = getMainSettings().agentMemory !== false
    agentSelfImprove = getMainSettings().agentSelfImprove !== false
  } catch {
    // settings not initialized — defaults
  }
  return JSON.stringify({
    kbs: opts.kbs ?? [],
    enabledSkillPaths: enabledSkillPaths.join('\n'),
    agentMemory,
    agentSelfImprove,
  })
}

function disposeEntry(sessionId: string): void {
  const e = workerPool.get(sessionId)
  if (!e) return
  workerPool.delete(sessionId)
  const c = e.run
  e.run = null
  if (c && !c.settled) {
    // Forced teardown (settings change, session delete, concurrent reuse) —
    // settle the pending run as cancelled instead of hanging its Promise.
    c.onEvent({ sessionId: c.sessionId, runId: c.runId, kind: 'cancelled', ts: Date.now() })
    c.finalize(false, 'cancelled')
  }
  // finalize may have installed the idle timer — clear it after.
  if (e.idleTimer) {
    clearTimeout(e.idleTimer)
    e.idleTimer = null
  }
  try {
    e.rl.close()
  } catch {
    /* ignore */
  }
  e.spawnCleanup()
  if (!e.child.exited()) e.child.kill()
  if (e.egressHandle) {
    e.egressHandle.close().catch(() => {
      /* ignore */
    })
  }
}


function makeEntry(
  sessionId: string,
  dr: string,
  identity: string,
  child: SandboxChild,
  spawnCleanup: () => void,
  egressHandle: { port: number; close: () => Promise<void> } | undefined,
  proxyPort: number | undefined,
  networkAllowlist: string[] | undefined,
  privateTmp: string,
): PoolEntry {
  const entry: PoolEntry = {
    sessionId,
    dr,
    child,
    rl: readline.createInterface({ input: child.stdout, crlfDelay: Infinity }),
    spawnCleanup,
    egressHandle,
    proxyPort,
    networkAllowlist,
    privateTmp,
    identity,
    inUse: false,
    idleTimer: null,
    run: null,
    lastStderr: [],
    lastStderrBytes: 0,
  }
  entry.rl.on('error', () => {
    /* closed during cleanup */
  })
  child.stdout.on('error', () => {
    /* pipe already closed */
  })

  // stderr passthrough + crash tail ring (swallow EPIPE when worker dies).
  if (child.stderr) {
    child.stderr.on('error', () => {
      /* pipe already closed */
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      process.stderr.write(`[agentWorker] ${text}`)
      for (const line of text.split('\n')) {
        entry.lastStderr.push(line)
        entry.lastStderrBytes += line.length
        while (entry.lastStderr.length > 20 || entry.lastStderrBytes > 4096) {
          const dropped = entry.lastStderr.shift()
          if (dropped !== undefined) entry.lastStderrBytes -= dropped.length
        }
      }
    })
  }

  // Persistent JSONL loop — dispatches every line to the CURRENT run (entry.run).
  child.onError((err) => {
    appendDiag(dr, {
      phase: 'sandbox.error',
      failRank: 6,
      message: err.message,
      settled: entry.run?.settled ?? false,
    })
    const c = entry.run
    if (c && !c.settled) {
      const zh = mapSandboxError(`agentWorker spawn error: ${err.message}`)
      c.onEvent({ sessionId: c.sessionId, runId: c.runId, kind: 'error', ts: Date.now(), message: zh })
      c.finalize(false, zh)
    }
    disposeEntry(sessionId)
  })

  child.onExit((code, sig) => {
    appendDiag(dr, {
      phase: 'sandbox.exit',
      code,
      signal: sig ?? null,
      settled: entry.run?.settled ?? false,
      aborted: entry.run?.signal.aborted ?? false,
      stderrTail: entry.lastStderr.slice(),
    })
    const c = entry.run
    if (c && !c.settled) {
      if (c.signal.aborted) {
        c.onEvent({ sessionId: c.sessionId, runId: c.runId, kind: 'cancelled', ts: Date.now() })
        c.finalize(false, 'cancelled')
      } else if (code !== 0) {
        const stderrTail = entry.lastStderr.length ? '\n' + entry.lastStderr.slice(-3).join('\n') : ''
        const raw = `agentWorker exited with code ${code}${sig ? ` (${sig})` : ''}${stderrTail}`
        const zh = mapSandboxError(raw)
        c.onEvent({ sessionId: c.sessionId, runId: c.runId, kind: 'error', ts: Date.now(), message: zh })
        c.finalize(false, zh)
      } else {
        const stderrTail = entry.lastStderr.length ? '\n' + entry.lastStderr.slice(-3).join('\n') : ''
        const raw = `agentWorker exited without done event${stderrTail}`
        const zh = mapSandboxError(raw)
        c.onEvent({ sessionId: c.sessionId, runId: c.runId, kind: 'error', ts: Date.now(), message: zh })
        c.finalize(false, zh)
      }
    }
    disposeEntry(sessionId)
  })

  entry.rl.on('line', (line: string) => {
    const c = entry.run
    const msg = parseLine(line)
    if (!msg) return

    if (msg.type === 'ready') {
      // 'ready' fires once at process boot — start the run waiting on it.
      if (!c || c.started || c.settled) return
      c.sendStart()
      return
    }

    if (!c || c.settled) return

    // API-safe bridged set — worker-emitted events for these are stripped
    // (host synthesizes tool_start/end); builtins pass through.
    const allowed = new Set(listBridgedToolNames())

    if (msg.type === 'event') {
      const e = { ...msg.event, sessionId: c.sessionId, runId: c.runId } as AgentEvent
      // Mirror worker todo state so next run can rehydrate.
      if (e.kind === 'todo' && Array.isArray(e.tasks) && typeof e.nextId === 'number') {
        setTodoState(c.sessionId, {
          tasks: e.tasks.map((t) => ({
            id: t.id,
            subject: t.subject,
            status: t.status,
            ...(t.activeForm ? { activeForm: t.activeForm } : {}),
            ...(t.blockedBy?.length ? { blockedBy: t.blockedBy } : {}),
          })),
          nextId: e.nextId,
        })
      }
      // Bridged tool_start/tool_end are synthesized by the host — strip
      // worker-emitted ones. Builtin read/bash/edit/write pass through.
      if (e.kind === 'tool_start' || e.kind === 'tool_end') {
        const n = (e as { call?: { name?: string } }).call?.name
        if (n && !allowed.has(n)) c.onEvent(e)
        return
      }
      c.onEvent(e)
      if (e.kind === 'done') {
        c.finalize(true, 'done')
        return
      }
      if (e.kind === 'error' || e.kind === 'cancelled') {
        c.finalize(false, e.message || e.kind, e.fatiaoCode)
        return
      }
      return
    }

    if (msg.type === 'tool_call') {
      // JSONL 'line' callbacks lose ALS — handleHostToolCall re-enters
      // withAgentSessionId/withAgentRunId itself; call it directly.
      handleHostToolCall({
        callId: msg.callId,
        name: msg.name,
        args: msg.args,
        sessionId: c.sessionId,
        runId: c.runId,
        dataRoot: c.dr,
        allowSubagentTools: false, // Agent trio runs inside worker
        allowAskUser: true, // ask_user stub bridges to host HITL
        allowHostExt: false, // todo/memory/harness run inside worker
        settled: () => c.settled,
        onEvent: c.onEvent,
        reply: (replyMsg) => {
          if (!c.settled) entry.child.stdin.write(encode(replyMsg))
        },
      })
      return
    }

    if (msg.type === 'fatal') {
      const cc = classifyAgentError(msg.message)
      c.onEvent({
        sessionId: c.sessionId,
        runId: c.runId,
        kind: 'error',
        ts: Date.now(),
        message: cc.message,
        fatiaoCode: msg.fatiaoCode || cc.code,
      })
      entry.child.kill()
      c.finalize(false, cc.message, msg.fatiaoCode || cc.code)
      disposeEntry(sessionId)
      return
    }
  })

  return entry
}


function runOnEntry(
  entry: PoolEntry,
  args: {
    goal: string
    opts: RunSandboxedWorkerOpts
    dr: string
    llm: ReturnType<typeof resolveLlmConfig>
    sessionCwd: string
    piSessionDir: string
    privateTmp: string
    networkAllowlist: string[] | undefined
    proxyPort: number | undefined
    reuse: boolean
  },
): Promise<{ ok: boolean; message: string; fatiaoCode?: string }> {
  const {
    goal,
    opts,
    dr,
    llm,
    sessionCwd,
    piSessionDir,
    privateTmp,
    networkAllowlist,
    proxyPort,
    reuse,
  } = args
  const { sessionId, runId, signal, onEvent } = opts

  const buildStart = (): HostToWorker => {
    const toolNames = listBridgedToolNames()
    const toolParameters: Record<string, unknown> = {}
    const toolDescriptions: Record<string, string> = {}
    for (const apiName of toolNames) {
      const reg = fromApiToolName(apiName)
      if (isPluginInstanceTool(reg)) {
        toolParameters[apiName] =
          getPluginToolSchema(dr, reg) ?? { type: 'object', properties: {} }
        const pdef = getPluginToolDef(dr, reg)
        if (pdef?.description) toolDescriptions[apiName] = pdef.description
        continue
      }
      toolParameters[apiName] = parametersForRegistry(reg)
      const def = getTool(reg)
      if (def?.description) toolDescriptions[apiName] = def.description
    }

    const snap = getTodoState(sessionId)
    const initialTodoState =
      snap.tasks.length > 0 || snap.nextId > 1
        ? { tasks: snap.tasks.map((t) => ({ ...t })), nextId: snap.nextId }
        : undefined

    return {
      type: 'start',
      goal,
      sessionId,
      runId,
      sessionCwd,
      toolNames,
      toolParameters,
      toolDescriptions,
      provider: llm.provider,
      model: llm.model,
      agentMemory: getMainSettings().agentMemory !== false,
      agentSelfImprove: getMainSettings().agentSelfImprove !== false,
      piSessionDir,
      roots: [
        sessionCwd,
        piSessionDir,
        privateTmp,
        join(dr, 'agent'),
        join(dr, 'agent', 'memory'),
        join(dr, 'agent', 'harness'),
        join(dr, 'agent', 'skills'),
        join(dr, 'agent', 'skills', 'custom'),
        join(dr, 'agent', 'evolution', 'skills'),
      ],
      sandboxHardening: getMainSettings().sandboxHardening !== false,
      editLastUser: opts.editLastUser,
      ...(opts.kbs ? { kbs: opts.kbs } : {}),
      ...(networkAllowlist ? { networkAllowlist } : {}),
      ...(proxyPort ? { proxyPort } : {}),
      ...(initialTodoState ? { initialTodoState } : {}),
    }
  }

  return new Promise<{ ok: boolean; message: string; fatiaoCode?: string }>((resolve) => {
    const ctx: RunContext = {
      sessionId,
      runId,
      dr,
      signal,
      onEvent,
      settled: false,
      started: false,
      sendStart: () => {},
      finalize: () => {},
      abortTimer: null,
      cwdPoller: null,
      resolve,
    }

    const onAbort = (): void => {
      const wrote = entry.child.stdin.write(encode({ type: 'abort' }))
      appendDiag(dr, {
        phase: 'sandbox.abort',
        wrote,
        alreadyExited: entry.child.exited(),
      })
      ctx.abortTimer = setTimeout(() => {
        if (!entry.child.exited()) entry.child.kill()
      }, 2000)
    }

    const finalize = (ok: boolean, message: string, fatiaoCode?: string): void => {
      if (ctx.settled) return
      ctx.settled = true
      signal.removeEventListener('abort', onAbort)
      if (ctx.cwdPoller) {
        clearInterval(ctx.cwdPoller)
        ctx.cwdPoller = null
      }
      if (ctx.abortTimer) {
        clearTimeout(ctx.abortTimer)
        ctx.abortTimer = null
      }
      clearRun(sessionId, runId)
      ctx.resolve({ ok, message, ...(fatiaoCode ? { fatiaoCode } : {}) })
      // 15a: keep the worker process alive for the next run on this sessionId.
      entry.run = null
      entry.inUse = false
      entry.idleTimer = setTimeout(() => disposeEntry(sessionId), POOL_IDLE_MS)
      entry.idleTimer.unref()
    }
    ctx.finalize = finalize

    const sendStart = (): void => {
      try {
        entry.child.stdin.write(encode(buildStart()))
        ctx.started = true
      } catch (err) {
        // Registry not initialized / a bridged tool missing — surface a clean
        // error instead of an uncaught main-process exception (Electron popup).
        const raw = err instanceof Error ? err.message : String(err)
        appendDiag(dr, { phase: 'sandbox.startPayload', failRank: 7, message: raw, settled: ctx.settled })
        const zh = mapSandboxError(`agentWorker start payload failed: ${raw}`)
        onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
        finalize(false, zh)
      }
    }
    ctx.sendStart = sendStart

    entry.run = ctx

    if (signal.aborted) {
      onAbort()
      onEvent({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
      finalize(false, 'cancelled')
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })

    // 2s top-level cwd poller for artifact.create cards (agentWorker has
    // no sessionCards yet). Fail-open: card import is cosmetic.
    let seenTop = snapshotTopLevel(sessionCwd)
    ctx.cwdPoller = setInterval(() => {
      if (ctx.settled) return
      const now = snapshotTopLevel(sessionCwd)
      for (const [rel, st] of now) {
        const prev = seenTop.get(rel)
        if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) continue
        seenTop.set(rel, st)
        void importSessionCwdFile({
          absPath: join(sessionCwd, rel),
          sessionCwd,
          sessionId,
        })
          .then((meta) => {
            if (!meta || ctx.settled) return
            onEvent({
              sessionId,
              runId,
              kind: 'tool_end',
              ts: Date.now(),
              call: { name: 'artifact.create', args: {} },
              ok: true,
              result: { id: meta.id, format: meta.format, title: meta.title, status: meta.status },
            })
          })
          .catch(() => {
            /* fail-open */
          })
      }
    }, 2000)

    // Reused worker already booted ('ready' was sent once at process start) —
    // send the new run immediately. Fresh worker starts on 'ready'.
    if (reuse) ctx.sendStart()
  })
}


/**
 * Sandboxed agent host (15a): one live agentWorker process per sessionId.
 * First run spawns and waits for 'ready'; sequential runs reuse the process
 * when the worker identity matches. JSONL loop forwards bridged tool_call to
 * handleHostToolCall. Workers die on dispose / exit / 8min idle.
 */
export async function runSandboxedWorker(
  goal: string,
  opts: RunSandboxedWorkerOpts,
): Promise<{ ok: boolean; message: string; fatiaoCode?: string }> {
  const { sessionId, runId, signal, onEvent, dataRoot, modelOverride } = opts

  const dr = resolveDataRoot(dataRoot)
  const llm = resolveLlmConfig({ dataRoot: dr, override: modelOverride })

  // 1. Worker script must exist — fail closed before any spawn.
  let workerPath: string
  try {
    workerPath = resolveWorkerScriptPath('agentWorker.js')
    appendDiag(dr, {
      phase: 'sandbox.workerPath',
      ok: true,
      path: workerPath,
      isPackaged: app?.isPackaged ?? false,
      __dirname,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    appendDiag(dr, {
      phase: 'sandbox.workerPath',
      ok: false,
      failRank: 1,
      isPackaged: app?.isPackaged ?? false,
      __dirname,
      message: msg,
    })
    const zh = mapSandboxError(msg)
    onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
    return { ok: false, message: zh }
  }

  // 1b. Worker identity — decides whether the pooled worker for this sessionId
  // can be reused (15a).
  const identity = await computeWorkerIdentity(dr, opts)

  try {
    const rt = await getModelAuthRuntime()
    await ensureCustomProvidersRegistered(rt)
  } catch {
    // modelAuth dataRoot not ready; custom models won't work in sandbox
  }

  const sessionCwd = resolveSessionCwd(sessionId, dr)
  const piSessionDir = resolvePiSessionDir(sessionCwd)
  mkdirSync(sessionCwd, { recursive: true })
  mkdirSync(piSessionDir, { recursive: true })

  // 2. Pool first. Reuse keeps the existing egress proxy + privateTmp — the
  // worker's installNetworkLock / installFsJail are process-global and
  // idempotent, so a new proxyPort or tmp dir would black-hole the 2nd run.
  const pooled = workerPool.get(sessionId)
  if (pooled && !pooled.inUse && !pooled.child.exited() && pooled.identity === identity) {
    pooled.inUse = true
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer)
      pooled.idleTimer = null
    }
    appendDiag(dr, { phase: 'sandbox.reuse', pid: pooled.child.pid })
    return runOnEntry(pooled, {
      goal,
      opts,
      dr,
      llm,
      sessionCwd,
      piSessionDir,
      privateTmp: pooled.privateTmp,
      networkAllowlist: pooled.networkAllowlist,
      proxyPort: pooled.proxyPort,
      reuse: true,
    })
  }
  if (pooled) disposeEntry(sessionId)

  // 3. Fresh spawn: egress + Low-IL labels + restricted worker.
  let egressHandle: { port: number; close: () => Promise<void> } | undefined
  let proxyPort: number | undefined
  let networkAllowlist: string[] | undefined
  try {
    const eg = await startSandboxEgress(dr, llm)
    egressHandle = eg.egressHandle
    proxyPort = eg.proxyPort
    networkAllowlist = eg.networkAllowlist
  } catch (err) {
    appendDiag(dr, {
      phase: 'sandbox.egress.startFailed',
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    })
    throw err
  }

  const privateTmp = join(tmpdir(), `fatiao-sandbox-${runId}`)
  mkdirSync(privateTmp, { recursive: true })

  if (process.platform === 'win32') {
    const agentDirPath = join(dr, 'agent')
    const customSkillsDir = join(agentDirPath, 'skills', 'custom')
    const memoryDir = join(agentDirPath, 'memory')
    const harnessDir = join(agentDirPath, 'harness')
    const agentSessionsDir = join(agentDirPath, 'sessions')
    const evolutionSkillsDir = join(agentDirPath, 'evolution', 'skills')
    const labelDirs = [
      agentDirPath,
      customSkillsDir,
      sessionCwd,
      piSessionDir,
      privateTmp,
      memoryDir,
      harnessDir,
      agentSessionsDir,
      evolutionSkillsDir,
    ]
    for (const dir of labelDirs) mkdirSync(dir, { recursive: true })
    for (const dir of labelDirs) {
      await applyLowIntegrityLabel(dr, dir)
    }
  }

  const envExtra: Record<string, string> = {
    ELECTRON_RUN_AS_NODE: '1',
    PI_CODING_AGENT_DIR: join(dr, 'agent'),
    FATIAO_DATA_ROOT: dr,
    FATIAO_LLM_PROVIDER: llm.provider,
    FATIAO_LLM_MODEL: llm.model,
  }
  if (llm.apiKey && !llm.provider.startsWith('custom_') && !llm.provider.startsWith('plugin_')) {
    envExtra['FATIAO_LLM_API_KEY'] = llm.apiKey
  }

  const spawned = spawnSandboxedWorker({
    workerPath,
    envExtra,
    runId,
    cwd: sessionCwd,
  })

  appendDiag(dr, {
    phase: spawned.ok ? 'sandbox.spawn' : spawned.phase,
    ok: spawned.ok,
    platform: process.platform,
    failRank: spawned.ok ? undefined : spawned.failRank,
    message: spawned.ok ? undefined : spawned.message,
    pid: spawned.ok ? spawned.child.pid : undefined,
  })

  if (!spawned.ok) {
    const zh = mapSandboxError(spawned.message)
    onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
    await egressHandle?.close()
    return { ok: false, message: zh }
  }

  const entry = makeEntry(
    sessionId,
    dr,
    identity,
    spawned.child,
    spawned.cleanup,
    egressHandle,
    proxyPort,
    networkAllowlist,
    privateTmp,
  )
  workerPool.set(sessionId, entry)
  entry.inUse = true
  return runOnEntry(entry, {
    goal,
    opts,
    dr,
    llm,
    sessionCwd,
    piSessionDir,
    privateTmp,
    networkAllowlist,
    proxyPort,
    reuse: false,
  })
}

/** Legacy alias — keeps old importers working while agentIpc migrates. */
export const runPiGoalSandboxed = runSandboxedWorker

/** Kill the pooled worker for a session (session delete / identity mismatch). */
export function dispose(sessionId: string): void {
  disposeEntry(sessionId)
}

/** Kill every pooled worker (pool-affecting settings change, app teardown). */
export function disposeAll(_reason?: string): void {
  for (const sessionId of [...workerPool.keys()]) disposeEntry(sessionId)
}
