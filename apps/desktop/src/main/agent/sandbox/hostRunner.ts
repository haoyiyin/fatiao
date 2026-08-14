import { join } from 'path'
import { homedir, tmpdir } from 'os'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, lstatSync, statSync, readdirSync } from 'fs'
import { execFile } from 'child_process'
import { app } from 'electron'
import * as readline from 'readline'
import { resolveLlmConfig } from '../llmConfig'
import { ensureCustomProvidersRegistered, getModelAuthRuntime } from '../modelAuth'
import { getTool, invokeTool } from '../../tools/registry'
import { fromApiToolName, listBridgedToolNames } from '../piTools'
import { checkCircuit, recordResult, clearRun } from '../toolCircuitBreaker'
import { evaluateTool, riskForTool, resolveSessionCaptureFile } from '../bridgePolicy'
import { beginApprovalRunContext, endApprovalRunContext, requestApproval, requestEscalation, getRunSandboxMode, setEscalationGrantForwarder } from '../approvalQueue'
import type { EscalationGrant } from '../approvalQueue'
import type { PermissionConfig } from '@fatiao/shared'
import { FatiaoErrorMessageZh } from '@fatiao/shared'
import { beginAskUserRunContext, endAskUserRunContext, runWithAskUserContext } from '../askUserUi'
import { ASK_USER_QUESTION_TOOL_NAME, executeAskUserQuestion } from '../askUserTool'
import { parametersForRegistry } from '../toolTypebox'
import { appendDiag } from '../agentDiag'
import type { AgentEvent } from '../types'
import { classifyAgentError } from '../agentErrors'
import type { HostToWorker } from './protocol'
import { encode, parseLine } from './protocol'
import { mapSandboxError } from './sandboxErrors'
import { spawnSandboxedWorker, resolveWorkerScriptPath } from './spawnSandboxedWorker'
import { startEgressProxy } from './egressProxy'
import { resolveSessionCwd } from '../../session/store'
import { getMainSettings } from '../../settings/store'
import { resolvePiSessionDir } from '../piSessionStore'
import { getTodoState, setTodoState } from '../todo/todoStore'
import { importSessionCwdFile } from '../../artifact/tools'

const WATCH_SKIP = new Set(['pi-sessions', 'pi-subagents', 'node_modules', '.git'])

// P7.2b: per-run escalation-grant senders. The approvalQueue forwarder is a
// single module-level slot, so route by runId here (concurrent runs safe).
const escalationGrantSenders = new Map<string, (grant: EscalationGrant) => void>()
setEscalationGrantForwarder((runId, grant) => {
  escalationGrantSenders.get(runId)?.(grant)
})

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

function toPermissionConfig(
  input: PermissionConfig | 'default' | 'full' | undefined,
): PermissionConfig {
  if (typeof input === 'string') {
    return input === 'full'
      ? { sandbox: 'danger-full-access', approval: 'ask' }
      : { sandbox: 'workspace-write', approval: 'ask' }
  }
  return input ?? { sandbox: 'workspace-write', approval: 'ask' }
}

// P10.2a: the restricted token's WRITE_RESTRICTED pass-2 only allows writes to
// objects whose DACL names a restricting SID. Session dirs carry user/SYSTEM/Admins
// only, so inside-workspace writes would be denied — but the dir's mandatory
// integrity label is the actual enabler: dropping it to Low (matching the low-IL
// worker token) lets the write through without a broad Everyone ACE.
// ponytail: upgrade path = dedicated workspace capability SID (deepseek-style)
// if a path needs more than the low label; Everyone ACE deliberately dropped.
function applyLowIntegrityLabel(dr: string, dir: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      execFile('icacls', [dir, '/setintegritylevel', 'L'], { windowsHide: true }, (err) => {
        if (err) {
          appendDiag(dr, {
            phase: 'sandbox.lowIl',
            ok: false,
            path: dir,
            message: err.message,
          })
        }
        resolve()
      })
    } catch (err) {
      appendDiag(dr, {
        phase: 'sandbox.lowIl',
        ok: false,
        path: dir,
        message: err instanceof Error ? err.message : String(err),
      })
      resolve()
    }
  })
}

// Private per-run tmp: mkdtemp gives an unpredictable suffix (no pre-created
// junction can hijack the grant path); lstat+realpath confirm the created dir
// is a real directory resolving to exactly its own path before any icacls runs.
function ensurePrivateTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-sandbox-'))
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`private tmp is not a real directory: ${dir}`)
  }
  const real = realpathSync(dir)
  const same = process.platform === 'win32' ? real.toLowerCase() === dir.toLowerCase() : real === dir
  if (!same) {
    throw new Error(`private tmp resolves elsewhere: ${dir} -> ${real}`)
  }
  return dir
}

export async function runPiGoalSandboxed(
  goal: string,
  opts: {
    sessionId: string
    runId: string
    signal: AbortSignal
    onEvent: (e: AgentEvent) => void
    dataRoot?: string
    modelOverride?: { providerId: string; modelId: string }
    permissionMode?: PermissionConfig | 'default' | 'full'
    editLastUser?: boolean
    kbs?: Array<{ id: string; name: string }>
  },
): Promise<{ ok: boolean; message: string }> {
  const { sessionId, runId, signal, onEvent, dataRoot, modelOverride } = opts

  const dr = resolveDataRoot(dataRoot)
  const llm = resolveLlmConfig({ dataRoot: dr, override: modelOverride })

  // ── Network lock: egress proxy + worker allowlist (unless sandboxNetwork:'open') ──
  // Worker may only reach allowlisted hosts through the localhost CONNECT proxy.
  let egressHandle: { port: number; close: () => Promise<void> } | undefined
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
        } catch { /* ignore */ }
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
      // Known provider default endpoints (no baseUrl on the provider ⇒ built-in host)
      const defaults: Record<string, string> = {
        openai: 'api.openai.com:443',
        deepseek: 'api.deepseek.com:443',
        anthropic: 'api.anthropic.com:443',
        gemini: 'generativelanguage.googleapis.com:443',
        xai: 'api.x.ai:443',
        openrouter: 'openrouter.ai:443',
      }
      const key = llm.provider.startsWith('custom_') ? '' : llm.provider
      if (key && defaults[key]) hosts.add(defaults[key])
      networkAllowlist = [...hosts]
      egressHandle = await startEgressProxy(networkAllowlist, dr)
      proxyPort = egressHandle.port
    }
  } catch (err) {
    // Lock failure is a hard error — do NOT silently continue with lock off.
    appendDiag(dr, {
      phase: 'sandbox.egress.startFailed',
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    })
    throw err
  }

  // Ensure custom providers are registered on main so tool path sees them
  try {
    const rt = await getModelAuthRuntime()
    await ensureCustomProvidersRegistered(rt)
  } catch {
    // modelAuth dataRoot not ready; custom models won't work in sandbox
  }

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
    await egressHandle?.close()
    return { ok: false, message: zh }
  }

  // ── Spawn sandboxed worker ─────────────────────────────────────────────
  // Workspace-write workers must be able to write inside the three workspace
  // roots. Drop each dir's mandatory integrity label to Low (matching the
  // low-IL worker token) from the unrestricted main token BEFORE spawning —
  // the label, not an Everyone ACE, enables inside-workspace writes.
  // agentDir needs the same treatment in EVERY mode: ModelRuntime's auth store
  // creates lock files next to auth.json/models.json (proper-lockfile mkdir),
  // and the low-IL token otherwise gets EPERM → empty credential snapshot →
  // spurious E_NO_CREDENTIALS. Session dirs stay label-dropped only for
  // workspace-write and danger-full-access (worker must write pi-sessions).
  let privateTmp: string | undefined
  const sandboxMode = toPermissionConfig(opts.permissionMode).sandbox
  if (process.platform === 'win32') {
    const sessionCwd = resolveSessionCwd(sessionId, dr)
    const piSessionDir = resolvePiSessionDir(sessionCwd)
    const labelDirs = [join(dr, 'agent')]
    if (sandboxMode === 'workspace-write' || sandboxMode === 'danger-full-access') {
      labelDirs.push(sessionCwd, piSessionDir)
    }
    if (sandboxMode === 'workspace-write') {
      mkdirSync(piSessionDir, { recursive: true })
      try {
        privateTmp = ensurePrivateTmp()
      } catch (err) {
        appendDiag(dr, {
          phase: 'sandbox.privateTmp',
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        })
      }
      if (privateTmp) labelDirs.push(privateTmp)
    }
    for (const dir of labelDirs) {
      await applyLowIntegrityLabel(dr, dir)
    }
  }

  const spawned = spawnSandboxedWorker({
    workerPath,
    envExtra: {
      ELECTRON_RUN_AS_NODE: '1',
      ...(llm.apiKey ? { FATIAO_LLM_API_KEY: llm.apiKey } : {}),
      FATIAO_LLM_PROVIDER: llm.provider,
      FATIAO_LLM_MODEL: llm.model,
      FATIAO_DATA_ROOT: dr,
    },
    runId,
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

  const { child, job, cleanup: spawnCleanup } = spawned

  if (process.platform === 'win32') {
    appendDiag(dr, {
      phase: 'sandbox.job',
      ok: true,
      runId,
    })
  }

  // stderr passthrough — swallow EBADF/EPIPE when worker dies before dispose
  // Ring buffer of raw stderr lines (no [agentWorker] prefix) for crash tail.
  const lastStderr: string[] = []
  let lastStderrBytes = 0
  const pushStderr = (chunk: Buffer): void => {
    const text = chunk.toString('utf8')
    process.stderr.write(`[agentWorker] ${text}`)
    for (const line of text.split('\n')) {
      lastStderr.push(line)
      lastStderrBytes += line.length
      while (lastStderr.length > 20 || lastStderrBytes > 4096) {
        const dropped = lastStderr.shift()
        if (dropped !== undefined) lastStderrBytes -= dropped.length
      }
    }
  }
  if (child.stderr) {
    child.stderr.on('error', () => {
      /* pipe already closed */
    })
    child.stderr.on('data', pushStderr)
  }
  child.stdout.on('error', () => {
    /* pipe already closed */
  })

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  })
  rl.on('error', () => {
    /* closed during cleanup */
  })

  // ── Approval context: wire emit so gated tools can park for approval ──
  beginApprovalRunContext(sessionId, runId, onEvent, toPermissionConfig(opts.permissionMode))

  // ── Ask-user context: wire emit so HITL questionnaire can IPC to renderer ──
  beginAskUserRunContext(sessionId, runId, onEvent)

  return new Promise<{ ok: boolean; message: string }>((resolve) => {
    let settled = false
    let started = false
    let abortTimer: ReturnType<typeof setTimeout> | null = null
    let cwdPoller: ReturnType<typeof setInterval> | null = null

    // P7.2b: forward this worker's approved escalation grants into its stdin.
    const sendEscalationGrant = (grant: EscalationGrant): void => {
      if (settled) return
      try {
        child.stdin.write(
          encode({
            type: 'escalation-grant',
            grant: {
              argsHash: grant.argsHash,
              requestedMode: grant.requestedMode,
              expiresAt: grant.expiresAt,
            },
          }),
        )
      } catch {
        /* worker already gone */
      }
    }
    escalationGrantSenders.set(runId, sendEscalationGrant)

    const cleanup = (): void => {
      if (cwdPoller) {
        clearInterval(cwdPoller)
        cwdPoller = null
      }
      if (abortTimer) {
        clearTimeout(abortTimer)
        abortTimer = null
      }
      if (egressHandle) {
        const h = egressHandle
        egressHandle = undefined
        h.close().catch(() => {
          /* ignore */
        })
      }
      try {
        rl.close()
      } catch {
        /* ignore */
      }
      spawnCleanup()
    }

    const finalize = (ok: boolean, message: string): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      cleanup()
      escalationGrantSenders.delete(runId)
      endApprovalRunContext(runId)
      endAskUserRunContext(sessionId)
      clearRun(sessionId, runId);
      resolve({ ok, message })
    }

    const onAbort = (): void => {
      const wrote = child.stdin.write(encode({ type: 'abort' }))
      appendDiag(dr, {
        phase: 'sandbox.abort',
        wrote,
        alreadyExited: child.exited(),
      })
      abortTimer = setTimeout(() => {
        if (!child.exited()) {
          child.kill()
        }
      }, 2000)
    }

    if (signal.aborted) {
      onAbort()
      onEvent({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
      finalize(false, 'cancelled')
      return
    }

    signal.addEventListener('abort', onAbort, { once: true })

    // Child process error (spawn failure, etc.)
    child.onError((err) => {
      appendDiag(dr, {
        phase: 'sandbox.error',
        failRank: 6,
        message: err.message,
        settled,
      })
      if (settled) return
      const raw = `agentWorker spawn error: ${err.message}`
      const zh = mapSandboxError(raw)
      onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
      finalize(false, zh)
    })

    // Child exit without settled = worker died unexpectedly
    child.onExit((code, sig) => {
      appendDiag(dr, {
        phase: 'sandbox.exit',
        code,
        signal: sig ?? null,
        settled,
        aborted: signal.aborted,
        stderrTail: lastStderr.slice(),
      })
      if (settled) return
      if (signal.aborted) {
        onEvent({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
        finalize(false, 'cancelled')
      } else if (code !== 0) {
        const stderrTail = lastStderr.length ? '\n' + lastStderr.slice(-3).join('\n') : ''
        const raw = `agentWorker exited with code ${code}${sig ? ` (${sig})` : ''}${stderrTail}`
        const zh = mapSandboxError(raw)
        onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
        finalize(false, zh)
      } else {
        const stderrTail = lastStderr.length ? '\n' + lastStderr.slice(-3).join('\n') : ''
        const raw = `agentWorker exited without done event${stderrTail}`
        const zh = mapSandboxError(raw)
        onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
        finalize(false, zh)
      }
    })

    // ── Line protocol ──────────────────────────────────────────────────────

    rl.on('line', (line: string) => {
      if (settled) return

      const msg = parseLine(line)
      if (!msg) return

      // API-safe bridged set — worker-emitted events for these are stripped
      // (host synthesizes tool_start/end); builtins pass through.
      const allowed = new Set(listBridgedToolNames())

      if (msg.type === 'ready') {
        if (started) return
        started = true

        let startMsg: HostToWorker | undefined
        try {
          const sessionCwd = resolveSessionCwd(sessionId, dr)
          const piSessionDir = resolvePiSessionDir(sessionCwd)
          if (!existsSync(sessionCwd)) mkdirSync(sessionCwd, { recursive: true })
          // Private per-run tmp: workspace-write root (dataRoot dropped from jail).
          if (!privateTmp) privateTmp = ensurePrivateTmp()
          const tmpRoot = privateTmp as string
          // 顶层文件轮询 diff：新/变文件 → importSessionCwdFile 出卡
          let seenTop = snapshotTopLevel(sessionCwd)
          cwdPoller = setInterval(() => {
            if (settled) return
            const now = snapshotTopLevel(sessionCwd)
            for (const [rel, st] of now) {
              const prev = seenTop.get(rel)
              if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) continue
              seenTop.set(rel, st)
              void (async () => {
                const meta = await importSessionCwdFile({
                  absPath: join(sessionCwd, rel),
                  sessionCwd,
                  sessionId,
                })
                if (!meta) return
                onEvent({
                  sessionId,
                  runId,
                  kind: 'tool_end',
                  ts: Date.now(),
                  call: { name: 'artifact.create', args: {} },
                  ok: true,
                  result: { id: meta.id, format: meta.format, title: meta.title, status: meta.status },
                })
              })()
            }
          }, 2000)

          const toolNames = listBridgedToolNames()
          const toolParameters: Record<string, unknown> = {}
          const toolDescriptions: Record<string, string> = {}
          for (const apiName of toolNames) {
            const reg = fromApiToolName(apiName)
            toolParameters[apiName] = parametersForRegistry(reg)
            const def = getTool(reg)
            if (def?.description) toolDescriptions[apiName] = def.description
          }

          const snap = getTodoState(sessionId)
          const initialTodoState =
            snap.tasks.length > 0 || snap.nextId > 1
              ? { tasks: snap.tasks.map((t) => ({ ...t })), nextId: snap.nextId }
              : undefined

          startMsg = {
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
              tmpRoot,
              join(dr, 'agent'),
              join(dr, 'agent', 'memory'),
              join(dr, 'agent', 'harness'),
              join(dr, 'agent', 'skills'),
            ],
            sandboxHardening: getMainSettings().sandboxHardening !== false,
            editLastUser: opts.editLastUser,
            ...(opts.kbs ? { kbs: opts.kbs } : {}),
            ...(networkAllowlist ? { networkAllowlist } : {}),
            ...(proxyPort ? { proxyPort } : {}),
            ...(initialTodoState ? { initialTodoState } : {}),
          }
        } catch (err) {
          // Registry not initialized / a bridged tool missing — surface a clean
          // error instead of an uncaught main-process exception (Electron popup).
          const raw = err instanceof Error ? err.message : String(err)
          appendDiag(dr, { phase: 'sandbox.startPayload', failRank: 7, message: raw, settled })
          const zh = mapSandboxError(`agentWorker start payload failed: ${raw}`)
          onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
          finalize(false, zh)
          return
        }
        child.stdin.write(encode(startMsg))
        return
      }

      if (msg.type === 'event') {
        const e = {
          ...msg.event,
          sessionId,
          runId,
        }
        // Mirror worker todo state so next run can rehydrate
        if (e.kind === 'todo' && Array.isArray(e.tasks) && typeof e.nextId === 'number') {
          setTodoState(sessionId, {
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
        // Builtin tool events (read/bash/edit/write) come from the worker and
        // are forwarded as-is; bridged tool_start/tool_end are synthesized by
        // the host here, so any worker-emitted bridged events are stripped.
        if (e.kind === 'tool_start' || e.kind === 'tool_end') {
          const n = (e as { call?: { name?: string } }).call?.name
          if (n && !allowed.has(n)) onEvent(e)
          return
        }
        onEvent(e)
        if (e.kind === 'done') {
          finalize(true, 'done')
        } else if (e.kind === 'error' || e.kind === 'cancelled') {
          finalize(false, e.message || e.kind)
        }
        return
      }

      if (msg.type === 'tool_call') {
        const { callId, name, args } = msg

        // ── ask_user_question: host-only HITL, not in bridged list ──
        if (name === ASK_USER_QUESTION_TOOL_NAME) {
          void (async () => {
            try {
              const result = await runWithAskUserContext(sessionId, () =>
                executeAskUserQuestion(args, sessionId),
              )
              const text = result.content?.[0]?.text ?? JSON.stringify(result)
              if (settled) return
              child.stdin.write(
                encode({ type: 'tool_result', callId, ok: true, value: text }),
              )
            } catch (err) {
              if (settled) return
              const errMsg = err instanceof Error ? err.message : String(err)
              child.stdin.write(
                encode({ type: 'tool_result', callId, ok: false, message: errMsg }),
              )
            }
          })()
          return
        }

        // Worker sends API-safe names (mouse_moveTo); registry uses dotted ids.
        const registryName = fromApiToolName(name)

        if (!allowed.has(name)) {
          onEvent({
            sessionId,
            runId,
            kind: 'tool_end',
            ts: Date.now(),
            call: { name: registryName },
            ok: false,
            message: `unknown tool: ${name}`,
          })
          if (!settled) {
            child.stdin.write(
              encode({ type: 'tool_result', callId, ok: false, message: `unknown tool: ${name}` }),
            )
          }
          return
        }

        // Host synthesizes tool_start/end with product/registry id
        onEvent({
          sessionId,
          runId,
          kind: 'tool_start',
          ts: Date.now(),
          call: { name: registryName, args },
        })

        // P0.2 circuit breaker: check before invoking.
        const cbCheck = checkCircuit(sessionId, runId, registryName);
        if (!cbCheck.allowed) {
          if (settled) return;
          onEvent({
            sessionId,
            runId,
            kind: 'tool_end',
            ts: Date.now(),
            call: { name: registryName },
            ok: false,
            message: cbCheck.message,
          })
          child.stdin.write(
            encode({ type: 'tool_result', callId, ok: false, message: cbCheck.message }),
          )
          return
        }

        void (async () => {
          try {
            // Phase 2: mode-aware gate — denyList already excluded from allowlist.
            const gate = evaluateTool(registryName, getRunSandboxMode(runId) ?? 'read-only')
            if (gate === 'deny') {
              if (settled) return
              const denyMsg = FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO
              onEvent({
                sessionId,
                runId,
                kind: 'tool_end',
                ts: Date.now(),
                call: { name: registryName },
                ok: false,
                message: denyMsg,
              })
              child.stdin.write(
                encode({ type: 'tool_result', callId, ok: false, message: denyMsg }),
              )
              return
            }
            if (gate === 'ask') {
              const decision = await requestApproval(runId, {
                toolName: registryName,
                args,
                risk: riskForTool(registryName),
              })
              if (decision !== 'approved') {
                if (settled) return
                onEvent({
                  sessionId,
                  runId,
                  kind: 'tool_end',
                  ts: Date.now(),
                  call: { name: registryName },
                  ok: false,
                  message: `tool approval rejected: ${registryName}`,
                })
                child.stdin.write(
                  encode({ type: 'tool_result', callId, ok: false, message: `tool approval rejected: ${registryName}` }),
                )
                return
              }
            }

            const result = await invokeTool(registryName, args, { runId })
            // vision.capture writes under dataRoot; rewrite relative file to the
            // session cwd (same contract as the in-process bridge in piTools.ts).
            if (registryName === 'vision.capture' && args && typeof (args as { file?: unknown }).file === 'string') {
              const args2 = args as { file: string }
              args2.file = resolveSessionCaptureFile(args2.file, sessionId, dr)
            }
            // Record for circuit breaker
            recordResult(sessionId, runId, registryName, result.ok, result.message);

            if (settled) return
            onEvent({
              sessionId,
              runId,
              kind: 'tool_end',
              ts: Date.now(),
              call: { name: registryName },
              ok: result.ok,
              result: result.ok ? result.value : undefined,
              message: result.ok ? undefined : result.message,
            })

            child.stdin.write(
              encode(
                result.ok
                  ? { type: 'tool_result', callId, ok: true, value: result.value }
                  : { type: 'tool_result', callId, ok: false, message: result.message },
              ),
            )
          } catch (err) {
            if (settled) return
            const errMsg = err instanceof Error ? err.message : String(err)
            recordResult(sessionId, runId, registryName, false, errMsg);
            onEvent({
              sessionId,
              runId,
              kind: 'tool_end',
              ts: Date.now(),
              call: { name: registryName },
              ok: false,
              message: errMsg,
            })

            child.stdin.write(
              encode({ type: 'tool_result', callId, ok: false, message: errMsg }),
            )
          }
        })()
        return
      }

      if (msg.type === 'escalation-request') {
        void requestEscalation(runId, {
          requestedMode: msg.requestedMode,
          justification: msg.justification,
          argsHash: msg.argsHash,
        })
        return
      }

      if (msg.type === 'fatal') {
        const c = classifyAgentError(msg.message)
        onEvent({
          sessionId,
          runId,
          kind: 'error',
          ts: Date.now(),
          message: c.message,
          fatiaoCode: msg.fatiaoCode || c.code,
        })
        child.kill()
        finalize(false, c.message)
        return
      }
    })
  })
}
