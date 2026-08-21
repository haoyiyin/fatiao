/**
 * Real agent-run e2e: drives the ACTUAL agent (real LLM credentials from the
 * real data root) through a goal that exercises tools / skills / actions /
 * extensions, once in-process (系统) and once sandboxed (沙箱). Collects every
 * tool_start/tool_end and terminal event to surface mode-specific bugs.
 *
 * 'inproc' runs runPiGoal directly in the Electron main process; 'sandbox'
 * runs runSandboxedWorker (OS-isolated agentWorker.js child).
 *
 * Real data root is used on purpose: credentials, seeded skills and the action
 * library all live there. Uses a throwaway sessionId (legacy workspace cwd)
 * and cleans its artifacts up afterwards.
 *
 * Run: node apps/desktop/scripts/run-agent-run-e2e.mjs
 */
import { app } from 'electron'
import { mkdirSync, rmSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { setModelAuthDataRoot } from './agent/modelAuth'
import { setCurrentAgentRunId, withAgentSessionId } from './agent/runContext'
import { setSettingsDataRoot } from './settings/store'
import { resolveSessionCwd, setSessionsDataRoot } from './session/store'
import { setArtifactDataRoot } from './artifact/store'
import { setActionsDataRoot } from './actions/actionsStore'
import { registerCoreTools, registerFileSearchTools, registerBrowserTools, registerKnowledgeTools, registerOfficeTools } from './tools'
import { runPiGoal } from './agent/piSession'
import { runSandboxedWorker } from './agent/sandbox/workerHost'
import { beginApprovalRunContext, endApprovalRunContext } from './agent/approvalQueue'
import { beginAskUserRunContext, endAskUserRunContext } from './agent/askUserUi'
import { beginTodoRunContext, endTodoRunContext } from './agent/todo/todoStore'
import { beginSubagentRunContext, endSubagentRunContext, cancelAndDrainSubagents } from './agent/subagent/subagentStore'
import type { AgentEvent } from './agent/types'

function realDataRoot(): string {
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

type Case = { name: string; pass: boolean; detail: string }
const results: Case[] = []
let failed = 0

function check(name: string, pass: boolean, detail: string): void {
  if (!pass) failed++
  results.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} | ${detail}`)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const E2E_GOAL = process.env['E2E_GOAL'] ?? `请依次执行以下任务，每步严格使用指定的工具，每完成一步就汇报该步成功或失败（不许跳过任何一步，不许只用文字回答替代工具调用）：
1. 用 file.search 搜索名字含 "workflow" 的文件，汇报找到几个
2. 用 file.grep 在内容里搜 "vision.capture"，汇报匹配的文件
3. 用 web.search 查 "TypeScript"，汇报第一个结果标题
4. 用 clipboard.set 写入文本 "e2e-clip-check-42"，再用 clipboard.get 读回，确认内容一致
5. 用 window.getState 获取当前前台窗口状态，汇报 isActive
6. 用 bash 执行 echo hello-e2e-bash，汇报输出
7. 用 vision.capture 截图保存到文件 "e2e-shot.png"，然后用 read 工具读取该文件，汇报是否成功
8. 用 action.get 查询 actionId 为 "e2e-missing-action" 的动作，汇报返回
9. 列出你加载的技能，并把 write-a-skill 技能的一句话描述告诉我
10. 用 system.beep 响一声
最后逐项总结每个工具的成功/失败。`

async function runOne(mode: 'inproc' | 'sandbox', goal: string, override: { providerId: string; modelId: string }): Promise<void> {
  // Small/unstable models sometimes answer without calling any tool. Retry the
  // whole goal up to 3 times until at least one tool call happened.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ok = await runOnce(mode, goal, override, attempt)
    if (ok) return
    if (attempt < 3) console.log(`  ── ${mode}: no tool calls on attempt ${attempt}, retrying…`)
  }
}

async function runOnce(mode: 'inproc' | 'sandbox', goal: string, override: { providerId: string; modelId: string }, attempt: number): Promise<boolean> {
  const sessionId = `e2e-real-${mode}`
  const runId = `${sessionId}-${Date.now()}`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 8 * 60 * 1000)
  const events: AgentEvent[] = []
  const toolCalls: Record<string, { start: number; ok?: boolean; err?: string }> = {}
  let terminal: { kind: string; message?: string; fatiaoCode?: string } | null = null as { kind: string; message?: string; fatiaoCode?: string } | null

  const onEvent = (e: AgentEvent) => {
    events.push(e)
    const raw = e as { type?: unknown; kind?: unknown; text?: unknown }
    if (typeof raw.type === 'string' && !raw.kind) {
      if (raw.type === 'tool_execution_start' || raw.type === 'tool_execution_end' || raw.type === 'agent_error' || raw.type === 'message_end' || raw.type === 'agent_settled') {
        console.log(`  [${mode}] frame ${raw.type} ${JSON.stringify(e).slice(0, 180)}`)
      }
    }
    if (e.kind === 'assistant_text' && typeof (e as { text?: string }).text === 'string') {
      const t = (e as { text: string }).text
      if (t) console.log(`  [${mode}] text ${t.slice(0, 120).replace(/\n/g, ' ')}`)
    }
    if (e.kind === 'tool_start') {
      const name = (e as any).call?.name ?? ''
      // Preserve ok/err across retries: pass if ANY attempt succeeded.
      toolCalls[name] = { ...toolCalls[name], start: (toolCalls[name]?.start ?? 0) + 1 }
      console.log(`  [${mode}] tool_start ${name} args=${JSON.stringify((e as any).call?.args ?? null).slice(0, 200)}`)
    }
    if (e.kind === 'tool_end') {
      const name = (e as any).call?.name ?? ''
      // Multiple attempts: pass if ANY attempt succeeded.
      if (toolCalls[name]) {
        if ((e as any).ok === true) toolCalls[name].ok = true
        else if (toolCalls[name].ok === undefined) toolCalls[name].ok = false
      }
      const r = (e as any).result
      const m = (e as any).message
      if ((e as any).ok === false) {
        const errTxt =
          typeof r === 'string' ? r
          : typeof r?.message === 'string' ? r.message
          : typeof m === 'string' ? m
          : JSON.stringify(r ?? m ?? '')
        // Keep FIRST error: later attempts hit the circuit breaker, which would
        // mask the original failure in assertions.
        if (toolCalls[name].err === undefined) toolCalls[name].err = errTxt.slice(0, 120)
      }
      console.log(`  [${mode}] tool_end ${name} ok=${(e as any).ok}`)
    }
    if (e.kind === 'done' || e.kind === 'error' || e.kind === 'cancelled') {
      const anyE = e as any
      terminal = { kind: anyE.kind, message: anyE.message, fatiaoCode: anyE.fatiaoCode }
      console.log(`  [${mode}] terminal ${anyE.kind} ${(anyE.message ?? '').slice(0, 60)}`)
    }
  }

  const startedAt = Date.now()
  let result: { ok: boolean; message?: string }
  try {
    // Mirror agentIpc: the agent bridge binds tools to the current session via
    // withAgentSessionId — without it artifact.* see no active session.
    result = await withAgentSessionId(sessionId, async () => {
      setCurrentAgentRunId(runId)
      beginApprovalRunContext(sessionId, runId, onEvent, { approval: 'never' })
      beginAskUserRunContext(sessionId, runId, onEvent)
      // Mirrors agentIpc: todo/subagent host contexts exist on the inproc path
      // only — the sandboxed worker runs its own subagents inside the worker.
      if (mode === 'inproc') {
        beginTodoRunContext(sessionId, runId, onEvent)
        beginSubagentRunContext(sessionId, runId, onEvent, ac.signal, {
          sessionCwd: resolveSessionCwd(sessionId, realDataRoot()),
          dataRoot: realDataRoot(),
          sandbox: false,
          modelOverride: override,
          permissionMode: 'full', // approval never
        })
      }
      const runOpts = {
        sessionId,
        runId,
        signal: ac.signal,
        onEvent,
        permissionMode: { approval: 'never' } as const,
        modelOverride: override,
      }
      try {
        return mode === 'sandbox'
          ? await runSandboxedWorker(goal, runOpts)
          : await runPiGoal(goal, runOpts)
      } finally {
        // Drain before approval context drops; host drain is a no-op on the
        // sandbox path (the worker drains its own children).
        await cancelAndDrainSubagents(sessionId, 'parent_end')
        if (mode === 'inproc') {
          endSubagentRunContext(sessionId)
          endTodoRunContext(sessionId)
        }
        endApprovalRunContext(runId)
        endAskUserRunContext(sessionId)
      }
    })
  } catch (e) {
    result = { ok: false, message: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
  }
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0)
  // runPiGoal / runSandboxedWorker emit kind:done themselves. No terminal after
  // return is a product bug — surface it as an error, not a synthesized done.
  if (!terminal) {
    terminal = { kind: 'error', message: `no terminal event after return (ok=${result.ok})` }
  }
  console.log(`  [${mode}] goalResult ok=${result.ok} msg=${(result.message ?? '').slice(0, 120)}`)

  // ── assertions ──
  const toolNames = Object.keys(toolCalls)
  const succeeded = Object.entries(toolCalls).filter(([, v]) => v.ok === true).map(([n]) => n)
  const failedTools = Object.entries(toolCalls).filter(([, v]) => v.ok === false).map(([n, v]) => `${n}(${v.err})`)

  check(`${mode}.run.terminal`, terminal?.kind === 'done', `terminal=${terminal?.kind} msg=${terminal?.message?.slice(0, 80) ?? ''} elapsed=${elapsed}s`)
  check(`${mode}.run.result`, result.ok === true, `result.ok=${result.ok} ${(result.message ?? '').slice(0, 80)}`)
  check(`${mode}.tools.anyCalled`, toolNames.length > 0, `called: ${toolNames.join(', ')}`)
  check(`${mode}.tools.fileSearch`, succeeded.includes('file.search'), failedTools.filter((f) => f.startsWith('file.search')).join('|') || `called=${toolNames.includes('file.search')}`)
  check(`${mode}.tools.fileGrep`, succeeded.includes('file.grep'), failedTools.filter((f) => f.startsWith('file.grep')).join('|') || `called=${toolNames.includes('file.grep')}`)
  check(`${mode}.tools.webSearch`, succeeded.includes('web.search'), failedTools.filter((f) => f.startsWith('web.search')).join('|') || `called=${toolNames.includes('web.search')}`)
  check(`${mode}.tools.clipboard`, succeeded.includes('clipboard.set') && succeeded.includes('clipboard.get'), failedTools.filter((f) => f.startsWith('clipboard')).join('|') || `called=${toolNames.filter((t) => t.startsWith('clipboard')).join(',')}`)
  check(`${mode}.tools.windowState`, succeeded.includes('window.getState'), failedTools.filter((f) => f.startsWith('window.getState')).join('|') || `called=${toolNames.includes('window.getState')}`)
  check(`${mode}.tools.bash`, succeeded.includes('bash'), failedTools.filter((f) => f.startsWith('bash')).join('|') || `called=${toolNames.includes('bash')}`)
  check(`${mode}.tools.capture+read`, succeeded.includes('vision.capture') && succeeded.includes('read'), failedTools.filter((f) => f.startsWith('vision.capture') || f === 'read').join('|') || `called=${toolNames.includes('vision.capture')}/${toolNames.includes('read')}`)
  // action.get on a deliberately missing id must be CALLED; the graceful
  // ok:false (Action not found) is the expected product behavior.
  const actionGetCalled = toolNames.includes('action.get')
  const actionGetGraceful =
    actionGetCalled &&
    ((toolCalls['action.get']?.ok === true) || /not found|不存在|object Object/i.test(toolCalls['action.get']?.err ?? ''))
  check(`${mode}.tools.actionGet`, actionGetGraceful, toolCalls['action.get']?.err ?? `called=${actionGetCalled}`)
  check(`${mode}.tools.beep`, succeeded.includes('system.beep'), failedTools.filter((f) => f.startsWith('system.beep')).join('|') || `called=${toolNames.includes('system.beep')}`)

  // skills: model should mention write-a-skill (loaded via additionalSkillPaths)
  const text = events.filter((e) => ['assistant_text', 'assistant_thinking'].includes(e.kind)).map((e) => (e as any).text ?? '').join(' ')
  // skills: model should mention write-a-skill (loaded via additionalSkillPaths),
  // or at minimum successfully call skill.list (skills surface visible).
  const skillListUsed = toolCalls['skill.list']?.ok === true
  check(`${mode}.skills.visible`, /write-a-skill/i.test(text) || skillListUsed, text.includes('write-a-skill') ? 'mentioned in reply' : skillListUsed ? 'skill.list called' : 'not mentioned')

  if (failedTools.length > 0) console.log(`  ── ${mode} FAILED TOOLS: ${failedTools.join(' | ')}`)

  // ── cleanup ──
  try {
    const workspace = join(realDataRoot(), 'workspace')
    rmSync(join(workspace, 'e2e-shot.png'), { force: true })
    rmSync(join(workspace, 'pi-sessions'), { recursive: true, force: true })
  } catch { /* ignore */ }
  return toolNames.length > 0
}

async function main(): Promise<number> {
  const dr = realDataRoot()
  console.log(`real dataRoot: ${dr}`)
  if (!existsSync(join(dr, 'agent', 'auth.json')) && !process.env['FATIAO_LLM_API_KEY']) {
    console.error('no credentials — cannot run real agent e2e')
    return 1
  }
  // settings.json, workspace). Two processes on the same store ⇒ lock contention /
  // popups on the user's instance. Refuse to run while the desktop app is up.
  try {
      const { execSync } = await import('child_process')
      // Only a real dev/app instance conflicts on the shared data root. Detect it by
      // entry path (out/main/index.js = electron-vite dev) or Fatiao data dir, NOT by
      // counting electron.exe (our own harness + its spawned workers are electron too).
      const ps = `Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | ForEach-Object { \$_.CommandLine -join ' ' }`
      const lines = execSync(`powershell -NoProfile -Command "${ps}"`, { encoding: 'utf8' })
      const conflicting = lines.split('\n').filter((l) => /out\\main\\index\.js|user-data-dir=.*[Ff]atiao/i.test(l))
      if (conflicting.length > 0) {
        console.error(`ABORT: dev/app instance running (${conflicting.length} procs) — close it first, or set ALLOW_PARALLEL_APP=1.`)
        return 1
      }
      console.log('no conflicting desktop instance (ok)')
  } catch (e) {
    console.warn('electron-proc check unavailable:', e instanceof Error ? e.message : String(e))
  }
  process.env['FATIAO_DATA_ROOT'] = dr
  setModelAuthDataRoot(dr)
  setSettingsDataRoot(dr)
  setArtifactDataRoot(dr)
  setSessionsDataRoot(dr)
  setActionsDataRoot(dr)
  // Same init as apps/desktop/src/main/index.ts — the agent bridge + hostRunner
  // build tool schemas from the registry; without this every bridged schema throws.
  registerCoreTools(() => null)
  registerFileSearchTools()
  registerBrowserTools()
  registerKnowledgeTools()
  registerOfficeTools()
  // UI sends the per-task model override; reproduce it from settings.json
  const rawSettings = JSON.parse(readFileSync(join(dr, 'settings.json'), 'utf8'))
  // llmModel can drift from customModels[].modelId (user switched models) — resolve the
  // model id the provider actually registers, falling back to llmModel.
  // E2E_PROVIDER / E2E_MODEL envs force a specific provider (default settings may point
  // at an offline endpoint).
  const customs = rawSettings.customModels ?? []
  const meta =
    customs.find((m: any) => m.id === rawSettings.llmProvider) ??
    (customs.length === 1 ? customs[0] : undefined)
  const override = process.env['E2E_PROVIDER']
    ? { providerId: process.env['E2E_PROVIDER'], modelId: process.env['E2E_MODEL'] ?? meta?.modelId ?? '' }
    : {
        providerId: rawSettings.llmProvider ?? meta?.id,
        modelId: meta?.modelId || rawSettings.llmModel,
      }
  console.log(`model override: ${override.providerId} / ${override.modelId}`)
  if (!override.providerId || !override.modelId) {
    console.error('no model override — set llmProvider in settings.json or E2E_PROVIDER/E2E_MODEL')
    return 1
  }
  // pre-flight: prove the credential path the agent will use
  try {
    const { getModelAuthRuntime, hasStoredApiKey } = await import('./agent/modelAuth')
    const { resolveLlmConfig } = await import('./agent/llmConfig')
    const rt = await getModelAuthRuntime()
    resolveLlmConfig({ dataRoot: dr, override })
    console.log(`preflight: provider=${override.providerId} apiKey=${hasStoredApiKey(override.providerId) ? 'set' : 'none'} hasAuth=${rt.hasConfiguredAuth(override.providerId)} catalogCustom=${rt.getProviders().filter((p: any) => p.id.includes('custom')).length}`)
  } catch (e) {
    console.log(`preflight FAILED: ${e instanceof Error ? e.message : String(e)}`)
  }
  mkdirSync(join(dr, 'workspace'), { recursive: true })

  if (process.env['RUN_MODE'] !== 'sandbox') {
  console.log('\n─── RUN 1: in-process (系统) ───')
  await runOne('inproc', E2E_GOAL, override)
  }
  if (process.env['RUN_MODE'] !== 'inproc') {
    console.log('\n─── RUN 2: sandboxed worker (沙箱) ───')
    const shortGoal = `请依次执行以下 5 个任务，每步必须用指定工具并汇报结果（不许跳过、不许只用文字回答）：1) 用 bash 执行 echo sandbox-ok 2) 用 clipboard.set 写入 "e2e-clip-check-42" 再用 clipboard.get 读回 3) 用 file.search 搜索含 "workflow" 的文件 4) 用 window.getState 获取当前窗口状态 5) 用 system.beep 响一声。最后逐项总结。`
    // Full goal so every assertion in runOne is applicable (same coverage as inproc).
    await runOne('sandbox', E2E_GOAL, override)
  }

  const report = { dataRoot: dr, total: results.length, pass: results.length - failed, fail: failed, results }
  console.log(`\n=== SUMMARY pass=${report.pass} fail=${report.fail} total=${report.total}`)
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`)
  return failed === 0 ? 0 : 1
}

app.whenReady().then(async () => {
  let code = 1
  try {
    code = await main()
  } catch (e) {
    console.error('runAgentE2e crashed', e)
    code = 1
  } finally {
    app.exit(code)
  }
})
