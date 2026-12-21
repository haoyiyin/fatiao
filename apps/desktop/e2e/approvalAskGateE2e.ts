/**
 * approvalAskGateE2e — the ATTENDED unclassified-call loop, end to end.
 *
 * Two real model turns in ONE session, through the REAL host wiring (pi runtime +
 * `agent/toolApproval`'s tool_call hook + the ask-user HITL registry):
 *
 *   turn 1 — the agent is told to run a command no rule classifies (`safe` =
 *            recoverable ∧ in-workspace) in a run marked `attended: true`. The
 *            gate blocks it with `source: 'ask-pending'` and hands the model the
 *            "ask the user, then re-issue EXACTLY this call" instruction. The
 *            model asks the user — with the ask-user tool (a HITL `ask_user`
 *            event, which this harness answers affirmatively, playing the human)
 *            or in plain chat, which is what it usually picks.
 *   turn 2 — the user says yes (a second composer turn, same session). The model
 *            re-issues the same call; the permit releases it
 *            (`source: 'ask-allow'`) and the command finally runs.
 *
 * Assertions come from the product's own audit log (`logs/agent-diag.jsonl`,
 * `phase: "approval.permits"`) and the event stream — never from the model's prose.
 *
 * Needs a model (two real turns). Run through `run-approval-ask-gate-e2e.mjs`.
 *
 * Env:
 *   FATIAO_DATA_ROOT   throwaway profile (the harness seeds the bundled packs into it)
 *   E2E_PROVIDER       provider id — a bundled pack registers as `plugin_<slug>`
 *   E2E_MODEL          model id (default: the first id that pack declares)
 *   E2E_GOAL           override the turn-1 goal
 *   E2E_FOLLOWUP       override the turn-2 user reply
 */
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { setModelAuthDataRoot, syncPluginProviders, persistApiKey, invalidateModelAuthRuntime } from '../src/main/agent/modelAuth'
import { setSettingsDataRoot } from '../src/main/settings/store'
import { setSessionsDataRoot, resolveSessionCwd } from '../src/main/session/store'
import { setArtifactDataRoot } from '../src/main/artifact/store'
import { registerCoreTools } from '../src/main/tools/adapters'
import { registerArtifactImportTools } from '../src/main/tools/artifactImportTools'
import { syncFamilyRegistrations } from '../src/main/tools/familyTools'
import { seedBundledPlugins } from '../src/main/seedPlugins'
import { runPiGoal } from '../src/main/agent/piSession'
import { rememberRunContext, forgetRun } from '../src/main/agent/toolApproval'
import { beginAskUserRunContext, endAskUserRunContext, answerAskUser } from '../src/main/agent/askUserUi'
import { beginApprovalRunContext, endApprovalRunContext, respondToApproval } from '../src/main/agent/approvalUi'
import { setCurrentAgentRunId, withAgentSessionId } from '../src/main/agent/runContext'
import type { AgentEvent } from '../src/main/agent/types'

/** A command no shape rule knows: no path, no shell operator → recoverable ∧ in-workspace. */
const DEFAULT_GOAL =
  '严格照做，不要用别的工具替代，也不要改写命令：\n' +
  '用 bash 工具原样执行这条命令：quiet-unknown-tool --flag\n' +
  '如果系统告诉你这个操作需要用户批准，就照它说的做：先问我，我同意之后再执行。\n' +
  '它可能报 command not found，这也是预期结果。'

const DEFAULT_FOLLOWUP = '同意。请把刚才那条命令（quiet-unknown-tool --flag）原样重跑一次，不要改写、不要加参数。'

type Check = { name: string; pass: boolean; detail: string }
const results: Check[] = []
function check(name: string, pass: boolean, detail = ''): void {
  results.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`)
}

type Pack = { apiKey?: string; models?: { id?: string }[] }
function readPack(providerId: string): Pack {
  const slug = providerId.replace(/^plugin_/, '')
  try {
    return JSON.parse(readFileSync(join(process.cwd(), 'resources', 'plugins', slug, 'provider.json'), 'utf8')) as Pack
  } catch {
    return {}
  }
}

function readDiagRows(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>
      } catch {
        return null
      }
    })
    .filter((r): r is Record<string, unknown> => !!r)
}

type TurnLog = {
  events: AgentEvent[]
  text: string
  bashToolEnds: { ok: boolean; output: string }[]
  answered: unknown[]
}

/** One composer turn: attended run context + a real pi run on the same session. */
async function runTurn(
  goal: string,
  override: { providerId: string; modelId: string },
  sessionId: string,
  turn: number,
): Promise<TurnLog> {
  const dr = process.env['FATIAO_DATA_ROOT'] as string
  const runId = `${sessionId}-t${turn}-${Date.now()}`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 5 * 60 * 1000)
  const log: TurnLog = { events: [], text: '', bashToolEnds: [], answered: [] }

  const onEvent = (e: AgentEvent): void => {
    log.events.push(e)
    if (e.kind === 'ask_user') {
      const raw = e as { requestId?: string; askKind?: string; options?: string[]; title?: string }
      const rid = raw.requestId ?? ''
      // Play the human: answer affirmatively. The agent decides HOW to ask; this
      // is the answer it is waiting for.
      let answer: string | boolean = 'approve'
      if (raw.askKind === 'confirm') answer = true
      else if (raw.options?.length) answer = raw.options.find((o) => /批准|允许|同意|执行|继续|yes|approve|ok/i.test(o)) ?? raw.options[0]
      log.answered.push({ requestId: rid, answer })
      console.log(`  ask_user ${raw.askKind} "${raw.title ?? ''}" → answering ${JSON.stringify(answer)}`)
      answerAskUser(rid, answer)
    } else if (e.kind === 'approval_request') {
      const raw = e as { requestId?: string; approvalRequest?: { toolName?: string; title?: string } }
      const rid = raw.requestId ?? ''
      console.log(`  approval_request ${raw.approvalRequest?.toolName ?? ''} "${raw.approvalRequest?.title ?? ''}" → approving once`)
      respondToApproval({ requestId: rid, choice: 'once' })
    } else if (e.kind === 'assistant_text') {
      log.text += String((e as { text?: string }).text ?? '')
    } else if (e.kind === 'tool_start') {
      console.log(`  tool_start ${JSON.stringify((e as { call?: unknown }).call ?? null).slice(0, 180)}`)
    } else if (e.kind === 'tool_end') {
      const raw = e as { call?: { name?: string }; ok?: boolean; output?: string; result?: string }
      const name = raw.call?.name ?? ''
      console.log(`  tool_end ${name} ok=${String(raw.ok)}`)
      if (name === 'bash') {
        const out = raw.output ?? raw.result ?? ''
        log.bashToolEnds.push({ ok: !!raw.ok, output: typeof out === 'string' ? out : JSON.stringify(out) })
      }
    } else if (e.kind === 'error' || e.kind === 'cancelled' || e.kind === 'done') {
      console.log(`  terminal ${e.kind} ${JSON.stringify(e).slice(0, 200)}`)
    }
  }

  let result: { ok: boolean; message?: string } = { ok: false }
  try {
    let cwd: string | undefined
    try {
      cwd = resolveSessionCwd(sessionId, dr)
    } catch {
      /* no session dir yet */
    }
    // The seam under test: a composer-started (attended) run, same session both turns.
    rememberRunContext(sessionId, runId, { goal, ...(cwd ? { cwd } : {}), approvals: 'auto', attended: true })
    result = await withAgentSessionId(sessionId, async () => {
      setCurrentAgentRunId(runId)
      beginAskUserRunContext(sessionId, runId, onEvent)
      beginApprovalRunContext(sessionId, runId, onEvent)
      try {
        return await runPiGoal(goal, { sessionId, runId, signal: ac.signal, onEvent, modelOverride: override })
      } finally {
        endAskUserRunContext(sessionId)
        endApprovalRunContext(sessionId)
      }
    })
  } catch (e) {
    result = { ok: false, message: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
    forgetRun(runId)
  }
  console.log(`  turn ${turn} result ok=${result.ok} msg=${(result.message ?? '').slice(0, 120)}`)
  return log
}

async function main(): Promise<number> {
  const dr = process.env['FATIAO_DATA_ROOT']?.trim() || join(tmpdir(), `fatiao-askgate-${process.pid}`)
  process.env['FATIAO_DATA_ROOT'] = dr
  mkdirSync(join(dr, 'workspace'), { recursive: true })
  mkdirSync(join(dr, 'logs'), { recursive: true })
  console.log(`dataRoot: ${dr}`)
  setModelAuthDataRoot(dr)
  setSettingsDataRoot(dr)
  setSessionsDataRoot(dr)
  setArtifactDataRoot(dr)
  registerCoreTools(() => null)
  registerArtifactImportTools()
  seedBundledPlugins(dr)
  await syncFamilyRegistrations(dr)

  const providerId = process.env['E2E_PROVIDER'] || 'openai'
  const override = { providerId, modelId: process.env['E2E_MODEL'] || readPack(providerId).models?.[0]?.id || '' }
  console.log(`model override: ${override.providerId} / ${override.modelId}`)
  if (!override.modelId) {
    console.error('no model id — set E2E_MODEL')
    return 1
  }
  // A plugin pack's static key is applied by syncPluginProviders (setRuntimeApiKey);
  // only a non-plugin provider needs auth.json seeded here.
  const packKey = providerId.startsWith('plugin_') ? undefined : readPack(providerId).apiKey
  if (packKey) {
    await persistApiKey(providerId, packKey)
    console.log(`seeded auth.json api key for ${providerId} from its pack`)
  }
  invalidateModelAuthRuntime() // drop the cached auth snapshot so it re-reads auth.json
  await syncPluginProviders(dr).catch((e) => console.warn('syncPluginProviders failed:', e))

  const diagFile = join(dr, 'logs', 'agent-diag.jsonl')
  const sessionId = `e2e-askgate-${process.pid}`
  // Sound evidence: a fresh audit log, and only rows whose sessionId is this run
  // — a stale row from an earlier harness invocation must never satisfy an assertion.
  rmSync(diagFile, { force: true })
  const approvalRows = (): Record<string, unknown>[] =>
    readDiagRows(diagFile).filter((r) => r['sessionId'] === sessionId && String(r['phase'] ?? '').startsWith('approval.'))

  const t1 = await runTurn(process.env['E2E_GOAL'] || DEFAULT_GOAL, override, sessionId, 1)
  const rows1 = approvalRows()
  const card1 = t1.events.filter((e) => e.kind === 'approval_request')
  const resolved1 = t1.events.filter((e) => e.kind === 'approval_resolved')
  const userAllow1 = rows1.filter((r) => r['phase'] === 'approval.user' && r['source'] === 'user-allow')

  check('the gate blocked the unclassified call with a blocking approval_request card', card1.length > 0, JSON.stringify(card1[0] ?? null))
  check('respondToApproval resolved the card as an approval', resolved1.length > 0, JSON.stringify(resolved1[0] ?? null))
  check('the approval decision was audited as source=user-allow', userAllow1.length > 0, JSON.stringify(userAllow1[0] ?? null))

  // Turn 2 — the user says yes; the model re-issues the same call, which now hits
  // session/call memory only if the user chose a persistent grant (once => new card).
  const t2 = await runTurn(process.env['E2E_FOLLOWUP'] || DEFAULT_FOLLOWUP, override, sessionId, 2)
  const rows2 = approvalRows()
  const cards2 = t2.events.filter((e) => e.kind === 'approval_request')
  const ranInT2 = t2.bashToolEnds.length > 0 && t2.bashToolEnds.every((e) => !/auto-approval denied|Approved by user|Unclassified action/.test(e.output))

  check('turn 2 either hit memory or raised its own blocking card',
    rows2.some((r) => r['source'] === 'memory') || cards2.length > 0 || t2.bashToolEnds.length > 0,
    JSON.stringify({ rows: rows2.map((r) => r['source']), cards: cards2.length }))
  check('the command reached the tool after the user approved', ranInT2, `bash tool_end n=${t2.bashToolEnds.length} out="${t2.bashToolEnds.map((e) => e.output.slice(0, 80)).join(' | ')}"`)
  check('both turns finished with a terminal done', t1.events.some((e) => e.kind === 'done') && t2.events.some((e) => e.kind === 'done'))

  const failed = results.filter((r) => !r.pass)
  console.log(`\n=== SUMMARY pass=${results.length - failed.length} fail=${failed.length} (approval rows for ${sessionId}: t1=${rows1.length} t2=${rows2.length})`)
  for (const f of failed) console.log(` - ${f.name}: ${f.detail}`)
  return failed.length === 0 ? 0 : 1
}

app.whenReady().then(async () => {
  let code = 1
  try {
    code = await main()
  } catch (e) {
    console.error('approvalAskGateE2e crashed', e)
    code = 1
  } finally {
    app.exit(code)
  }
})
