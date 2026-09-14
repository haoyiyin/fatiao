/**
 * Stop-must-keep-the-queue E2E — real sandboxed worker, real pi session, real stop.
 *
 * Regression target (2026-09-14): after Stop, the first queued message was sent as
 * its own turn and the queue ended up empty. Root cause: pi's AgentSession
 * auto-continues after a run (`while (await _handlePostAgentRun()) agent.continue()`)
 * and `_handlePostAgentRun` is driven by `agent.hasQueuedMessages()`, so a bare
 * `abort()` let the queue be drained into a brand-new (unaborted) run.
 * Fix = `abortKeepingQueue` (queueOps): hold the Agent queues across the abort.
 *
 * This entry drives the REAL product path: `runSandboxedWorker` (the same call
 * agentIpc makes) + `sandboxFollowUp` (the same call submitGoal makes) + aborting
 * the run's AbortController (what `agent:cancel` does).
 *
 * Run: node apps/desktop/scripts/run-stop-queue-e2e.mjs
 */
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { setModelAuthDataRoot, getModelAuthRuntime, hasStoredApiKey } from './agent/modelAuth'
import { setCurrentAgentRunId, withAgentSessionId } from './agent/runContext'
import { setSettingsDataRoot } from './settings/store'
import { resolveSessionCwd, setSessionsDataRoot } from './session/store'
import { setArtifactDataRoot } from './artifact/store'
import { registerSkillTools, registerPluginTools } from './tools'
import { registerArtifactImportTools } from './tools/artifactImportTools'
import { syncFamilyRegistrations } from './tools/familyTools'
import { seedBundledPlugins } from './seedPlugins'
import { runSandboxedWorker, sandboxFollowUp, dispose, setSandboxEventSink } from './agent/sandbox/workerHost'
import { beginApprovalRunContext, endApprovalRunContext } from './agent/approvalQueue'
import { beginAskUserRunContext, endAskUserRunContext } from './agent/askUserUi'
import { cancelAndDrainSubagents } from './agent/subagent/subagentStore'
import type { AgentEvent } from './agent/types'

const MARKER = 'E2E_QUEUE_MARKER_42'
/** Deterministic ~8s of wall clock through a real tool call. */
const SLOW_GOAL =
  '请只做一件事：用 bash 工具执行 "ping -n 8 127.0.0.1"，等它跑完（大约 8 秒）后汇报输出行数。不要用别的命令代替，不要提前结束。'

function realDataRoot(): string {
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

let failed = 0
function check(name: string, pass: boolean, detail: string): void {
  if (!pass) failed++
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} | ${detail}`)
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function waitUntil(fn: () => boolean, timeoutMs: number, label: string): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true
    await sleep(200)
  }
  console.log(`  (timeout waiting for ${label} after ${timeoutMs}ms)`)
  return false
}

/** Newest pi-sessions file for the session cwd; disk truth of what pi was asked to run. */
function newestPiSessionFile(cwd: string): string | null {
  const dir = join(cwd, 'pi-sessions')
  if (!existsSync(dir)) return null
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return files[0] ?? null
}

function userTurnsInFile(file: string): string[] {
  const out: string[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const j = JSON.parse(line)
      const m = j.message ?? j
      if (m?.role === 'user') {
        const c = m.content
        const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: { text?: string }) => x?.text ?? '').join('') : ''
        if (text) out.push(text)
      }
    } catch {
      /* partial line while pi is writing */
    }
  }
  return out
}

async function main(): Promise<number> {
  const dr = realDataRoot()
  console.log(`dataRoot: ${dr}`)
  if (!hasStoredApiKey) console.log('warn: hasStoredApiKey missing')

  // Same guard as runAgentE2e: two writers on one data root cause lock noise.
  try {
    const { execSync } = await import('child_process')
    const ps = `Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | ForEach-Object { \$_.CommandLine -join ' ' }`
    const lines = execSync(`powershell -NoProfile -Command "${ps}"`, { encoding: 'utf8' })
    const conflicting = lines.split('\n').filter((l) => /out\\main\\index\.js/i.test(l))
    if (conflicting.length > 0 && !process.env['ALLOW_PARALLEL_APP']) {
      console.error(`ABORT: dev/app instance running (${conflicting.length}) — close it or set ALLOW_PARALLEL_APP=1.`)
      return 1
    }
  } catch (e) {
    console.warn('process check unavailable:', e instanceof Error ? e.message : String(e))
  }

  setModelAuthDataRoot(dr)
  setSettingsDataRoot(dr)
  setArtifactDataRoot(dr)
  setSessionsDataRoot(dr)
  registerSkillTools()
  registerPluginTools()
  registerArtifactImportTools()
  seedBundledPlugins(dr)
  await syncFamilyRegistrations(dr)

  const rawSettings = JSON.parse(readFileSync(join(dr, 'settings.json'), 'utf8'))
  const customs: Array<{ id: string; modelId?: string }> = rawSettings.customModels ?? []
  const meta = customs.find((m) => m.id === rawSettings.llmProvider) ?? (customs.length === 1 ? customs[0] : undefined)
  const override = process.env['E2E_PROVIDER']
    ? { providerId: process.env['E2E_PROVIDER'], modelId: process.env['E2E_MODEL'] ?? meta?.modelId ?? '' }
    : { providerId: rawSettings.llmProvider ?? meta?.id, modelId: meta?.modelId || rawSettings.llmModel }
  console.log(`model override: ${override.providerId} / ${override.modelId}`)
  if (!override.providerId || !override.modelId) {
    console.error('no model override — set llmProvider in settings.json or E2E_PROVIDER/E2E_MODEL')
    return 1
  }
  try {
    await getModelAuthRuntime()
  } catch {
    /* best-effort: runSandboxedWorker re-resolves auth itself */
  }

  const sessionId = 'e2e-stop-queue'
  const runId = `${sessionId}-${Date.now()}`
  const sessionCwd = resolveSessionCwd(sessionId, dr)
  mkdirSync(sessionCwd, { recursive: true })
  console.log(`session cwd: ${sessionCwd}`)

  const ac = new AbortController()
  const events: AgentEvent[] = []
  const queueSnapshots: string[][] = []
  const userMessages: string[] = []
  let toolStarted = false
  let terminal: string | null = null

  const onEvent = (e: AgentEvent): void => {
    events.push(e)
    const any = e as unknown as { kind?: string; text?: string; followUp?: string[]; message?: string; call?: { name?: string } }
    if (e.kind === 'tool_start') {
      toolStarted = true
      console.log(`  [tool_start] ${any.call?.name ?? ''}`)
    }
    if (e.kind === 'queue_update') {
      const fu = [...(any.followUp ?? [])]
      queueSnapshots.push(fu)
      console.log(`  [queue_update] followUp=${JSON.stringify(fu)}`)
    }
    if (e.kind === 'user_message') {
      userMessages.push(String(any.text ?? ''))
      console.log(`  [user_message] ${String(any.text ?? '').slice(0, 70).replace(/\n/g, ' ')}`)
    }
    if (e.kind === 'done' || e.kind === 'error' || e.kind === 'cancelled') {
      terminal = e.kind
      console.log(`  [terminal] ${e.kind} ${any.message ?? ''}`)
    }
  }
  setSandboxEventSink(onEvent)

  const runPromise = withAgentSessionId(sessionId, async () => {
    setCurrentAgentRunId(runId)
    beginApprovalRunContext(sessionId, runId, onEvent, { approval: 'never' })
    beginAskUserRunContext(sessionId, runId, onEvent)
    try {
      return await runSandboxedWorker(SLOW_GOAL, {
        sessionId,
        runId,
        signal: ac.signal,
        onEvent,
        permissionMode: { approval: 'never' },
        modelOverride: override,
      })
    } finally {
      await cancelAndDrainSubagents(sessionId, 'parent_end')
      endApprovalRunContext(runId)
      endAskUserRunContext(sessionId)
    }
  })

  // ── 1. run must be live before we queue ──────────────────────────────
  const live = await waitUntil(() => toolStarted, 90_000, 'first tool_start')
  check('run.liveBeforeStop', live, `toolStarted=${toolStarted} events=${events.length}`)

  // ── 2. queue a follow-up (same call submitGoal makes) ────────────────
  const fu = await sandboxFollowUp(sessionId, MARKER)
  check('queue.accepted', fu.ok === true, JSON.stringify(fu))
  const visible = await waitUntil(() => queueSnapshots.some((q) => q.includes(MARKER)), 20_000, 'queue_update with marker')
  check('queue.visible', visible, `snapshots=${JSON.stringify(queueSnapshots)}`)

  // ── 3. STOP (what agent:cancel does to the run) ──────────────────────
  console.log('  → abort()')
  ac.abort()
  const result = await runPromise
  console.log(`  run resolved: ${JSON.stringify(result).slice(0, 160)}`)
  check('run.cancelled', result.ok === false && terminal === 'cancelled', `terminal=${terminal} result=${result.message ?? ''}`)

  // Give any post-run auto-continue a chance to surface (it fires immediately).
  await sleep(5000)

  // ── 4. queue must still be there; nothing may have been delivered ────
  const lastQueue = queueSnapshots[queueSnapshots.length - 1] ?? []
  check('queue.kept', lastQueue.includes(MARKER), `last queue_update=${JSON.stringify(lastQueue)}`)
  check(
    'queue.notSentAsTurn',
    !userMessages.some((t) => t.includes(MARKER)),
    `userMessages=${JSON.stringify(userMessages.map((t) => t.slice(0, 40)))}`,
  )

  const piFile = newestPiSessionFile(sessionCwd)
  const turns = piFile ? userTurnsInFile(piFile) : []
  check('piSession.noMarkerTurn', !turns.some((t) => t.includes(MARKER)), `piFile=${piFile ?? 'none'} turns=${turns.length}`)

  // ── 5. the queue is really still pi's (idle session refuses new followUps) ─
  const again = await sandboxFollowUp(sessionId, 'E2E_SECOND')
  console.log(`  followUp after stop: ${JSON.stringify(again)}`)
  check('queue.stillOwnedByPi', again.ok === false, `expected rejection while idle, got ${JSON.stringify(again)}`)

  // ── 6. nothing was lost: the next run delivers the queued message ────
  const ac2 = new AbortController()
  userMessages.length = 0
  const result2 = await withAgentSessionId(sessionId, async () => {
    setCurrentAgentRunId(`${sessionId}-2`)
    beginApprovalRunContext(sessionId, `${sessionId}-2`, onEvent, { approval: 'never' })
    beginAskUserRunContext(sessionId, `${sessionId}-2`, onEvent)
    try {
      return await runSandboxedWorker('用 bash 执行 echo second-run 然后一句话汇报。', {
        sessionId,
        runId: `${sessionId}-2`,
        signal: ac2.signal,
        onEvent,
        permissionMode: { approval: 'never' },
        modelOverride: override,
      })
    } finally {
      await cancelAndDrainSubagents(sessionId, 'parent_end')
      endApprovalRunContext(`${sessionId}-2`)
      endAskUserRunContext(sessionId)
    }
  })
  console.log(`  second run resolved: ${JSON.stringify(result2).slice(0, 120)}`)
  check(
    'queue.survivedStopAndRanLater',
    userMessages.some((t) => t.includes(MARKER)),
    `userMessages=${JSON.stringify(userMessages.map((t) => t.slice(0, 40)))}`,
  )

  // cleanup: kill the pooled worker; keep the session dir (throwaway id reused).
  dispose(sessionId)
  rmSync(join(sessionCwd, 'pi-sessions'), { recursive: true, force: true })

  console.log(`\n=== SUMMARY fail=${failed}`)
  return failed === 0 ? 0 : 1
}

void app.whenReady().then(async () => {
  let code = 1
  try {
    code = await main()
  } catch (e) {
    console.error('stopQueueE2e crashed', e)
    code = 1
  } finally {
    app.exit(code)
  }
})
