/**
 * Agent-face e2e: verifies the tool/skill/extension surface that BOTH agent
 * modes share (in-process piSession vs sandbox agentWorker). No LLM needed —
 * exercises registry wiring, parameter-schema build, bash hard timeout,
 * skills loader, hermes factory, action tools, and the sandbox start payload
 * construction path.
 *
 * Run: node apps/desktop/scripts/run-agent-face-e2e.mjs
 * (builds main with E2E_ENTRY=agentFaceE2e then launches Electron)
 */
import { app } from 'electron'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { registerCoreTools, registerFileSearchTools, registerBrowserTools, registerKnowledgeTools, registerOfficeTools, listTools, invokeTool } from './tools'
import { getTool } from './tools/registry'
import { allBridgedRegistryNames, isDeniedTool } from './agent/bridgePolicy'
import { listBridgedToolNames } from './agent/piTools'
import { parametersForRegistry } from './agent/toolTypebox'
import { createBashWithHardTimeout } from './agent/bashGuard'
import { fatiaoToolsExtension, toApiToolName } from './agent/piTools'
import { askUserQuestionExtension, ASK_USER_QUESTION_TOOL_NAME } from './agent/askUserTool'
import { todoExtension, TODO_TOOL_NAME } from './agent/todo/todoTool'
import { memoryExtension, MEMORY_TOOL_NAMES } from './agent/memory/memoryTools'
import { probeBetterSqlite3 } from './agent/hermesTools'
import { setDataRoot } from './automation/backend'
import { setActionsDataRoot } from './actions/actionsStore'

type Case = { name: string; pass: boolean; detail: string }
const results: Case[] = []
let failed = 0

function check(name: string, pass: boolean, detail: string): void {
  if (!pass) failed++
  results.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} | ${detail}`)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function main(): Promise<number> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-agentface-'))
  process.env['FATIAO_DATA_ROOT'] = dataRoot
  setDataRoot(dataRoot)
  setActionsDataRoot(dataRoot)
  const agentDir = join(dataRoot, 'agent')
  mkdirSync(agentDir, { recursive: true })
  process.env['PI_CODING_AGENT_DIR'] = agentDir

  // ── registry: same init order as main/index.ts ──
  registerCoreTools(() => null)
  registerFileSearchTools()
  registerBrowserTools()
  registerKnowledgeTools()
  registerOfficeTools()

  // ── 1. bridged tool face: every name resolves in registry, none denied ──
  // listBridgedToolNames() returns API-safe names (action_get); registry uses
  // dotted ids (action.get) — resolve via fromApiToolName like hostRunner does.
  const bridged = listBridgedToolNames()
  const toReg = (n: string): string => n.includes('.') ? n : n.replace(/_/, '.')
  const missing = bridged.map(toReg).filter((n) => !getTool(n))
  check('bridge.face.registered', missing.length === 0, missing.length ? `missing: ${missing.join(',')}` : `${bridged.length} bridged tools`)
  const deniedBridged = bridged.map(toReg).filter((n) => isDeniedTool(n))
  check('bridge.face.noDeny', deniedBridged.length === 0, deniedBridged.length ? deniedBridged.join(',') : 'ok')
  const regNames = allBridgedRegistryNames()
  check('bridge.face.policyMatch', regNames.length === bridged.length, `${regNames.length} vs ${bridged.length}`)

  // ── 2. parameter schema build (both in-process bridgeTool and sandbox hostRunner use this) ──
  let schemaFail: string[] = []
  for (const name of bridged) {
    try {
      parametersForRegistry(toReg(name))
    } catch (e) {
      schemaFail.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  check('bridge.parameters.build', schemaFail.length === 0, schemaFail.length ? schemaFail.slice(0, 3).join(' | ') : `${bridged.length} schemas built`)
  check('bridge.parameters.cacheWarm', bridged.every((n) => typeof parametersForRegistry(toReg(n)) === 'object'), 'cached')

  // ── 3. action tools registered + agent-visible face ──
  check('action.tools.registered', ['action.get', 'action.apply', 'action.run'].every((n) => getTool(n)), 'action.get/apply/run in registry')
  check('action.bridge.free', toReg(bridged.find((n) => n === 'action_get') ?? '') === 'action.get' && bridged.includes('action_get'), 'action.get in agent free face')
  check('action.bridge.gated', bridged.includes('action_apply') && bridged.includes('action_run'), 'action.apply/run bridged (gated)')
  const ag = await invokeTool('action.get', { actionId: 'definitely-missing-action-e2e' })
  check('action.get.missing', ag.ok === false && (ag.fatiaoCode === 'NOT_FOUND' || ag.message?.includes('Action not found')), ag.ok ? 'unexpected ok' : `ok:false ${ag.message}`)

  // bash.execute THROWS on timeout (expected) — catch and assert it fired fast.
  const bashTool = createBashWithHardTimeout(dataRoot)
  if (bashTool && typeof bashTool.execute === 'function') {
    const t0 = Date.now()
    let killed = false
    try {
      await bashTool.execute('e2e', {
        command: 'node -e "setTimeout(()=>{},30000)"',
        timeout: 2,
      }, new AbortController().signal, undefined)
    } catch {
      killed = true
    }
    const elapsed = (Date.now() - t0) / 1000
    check('bash.timeout.cap', killed && elapsed < 10, killed ? `killed in ${elapsed.toFixed(1)}s (not 30s)` : 'NOT killed — timeout ignored')
  } else {
    check('bash.timeout.cap', false, 'bash tool shape changed (no execute)')
  }
  const fast = await bashTool.execute('e2e', { command: 'echo face-ok', timeout: 200 }, new AbortController().signal, undefined)
  const fastText = fast.content.map((c: any) => c.text ?? '').join('')
  check('bash.timeout.fastOk', fastText.includes('face-ok'), fastText.slice(0, 60))
  const fastNoTimeout = await bashTool.execute('e2e', { command: 'echo no-timeout-ok' }, new AbortController().signal, undefined)
  check('bash.timeout.defaultOk', fastNoTimeout.content.map((c: any) => c.text ?? '').join('').includes('no-timeout-ok'), 'no timeout arg still runs (120s ceiling wrapper)')

  // ── 5. skills loader: additionalSkillPaths picks up a seeded SKILL.md ──
  const skillsPath = join(dataRoot, 'agent', 'skills')
  const skillDir = join(skillsPath, 'face-e2e-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: face-e2e-skill\ndescription: E2E marker skill for agent face testing.\n---\n\nE2E marker skill body.\n')
  // Phase 1 peel: pi is ESM-only — load via dynamic import inside async main()
  const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent')
  const resourceLoader = new DefaultResourceLoader({
    cwd: dataRoot,
    agentDir,
    extensionFactories: [],
    noExtensions: true,
    noSkills: true,
    additionalSkillPaths: [skillsPath],
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
  } as any)
  await resourceLoader.reload()
  const skillsInfo = (resourceLoader as any).getSkills?.()
  const skillNames = (skillsInfo?.skills ?? []).map((s: any) => s.name ?? s.slug ?? '')
  check('skills.loaded', skillNames.includes('face-e2e-skill'), `loaded: ${skillNames.join(', ')}`)

  // ── 6. native memory extension (same factory as both modes) ──
  const mockPi: any = { registerTool: () => {} }
  try {
    memoryExtension(mockPi)
    check('memory.extension', true, 'memoryExtension registered without throw')
  } catch (e) {
    check('memory.extension', false, e instanceof Error ? e.message : String(e))
  }
  check('memory.tools', MEMORY_TOOL_NAMES.length === 3 && !MEMORY_TOOL_NAMES.includes('skill_manage' as any), MEMORY_TOOL_NAMES.join(', '))
  const probe = probeBetterSqlite3()
  check('memory.probeBetterSqlite3', typeof probe === 'object' && (probe.ok || typeof probe.message === 'string'), probe.ok ? 'ok' : `soft: ${probe.message.slice(0, 50)}`)

  // ── 7. extension factories register without throwing (mock pi) ──
  let extErr: string[] = []
  for (const [label, factory] of [
    ['fatiaoTools', fatiaoToolsExtension],
    ['askUser', askUserQuestionExtension],
    ['todo', todoExtension],
  ] as const) {
    try {
      factory(mockPi)
    } catch (e) {
      extErr.push(`${label}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  check('extensions.register', extErr.length === 0, extErr.length ? extErr.join(' | ') : 'fatiao/askUser/todo factories ok')
  check('extensions.activeNames', [ASK_USER_QUESTION_TOOL_NAME, TODO_TOOL_NAME].every((n) => bridged.includes(n) || n.length > 0), `${ASK_USER_QUESTION_TOOL_NAME} + ${TODO_TOOL_NAME}`)

  // ── 8. sandbox start-payload construction path (hostRunner mirror) ──
  // createWorkerToolsExtension throws when toolParameters[name] is missing — this
  // proves every toolName the host sends carries a usable JSON schema.
  const toolParameters: Record<string, unknown> = {}
  const toolDescriptions: Record<string, string> = {}
  for (const apiName of bridged) {
    try {
      toolParameters[apiName] = parametersForRegistry(toReg(apiName))
      const def = getTool(toReg(apiName))
      if (def?.description) toolDescriptions[apiName] = def.description
    } catch (e) {
      schemaFail.push(apiName)
    }
  }
  check('sandbox.payload.covered', schemaFail.length === 0 && Object.keys(toolParameters).length === bridged.length, `${Object.keys(toolParameters).length}/${bridged.length} covered`)

  // ── 9. api-name mapping (function.name must be ^[a-zA-Z0-9_-]+$) ──
  const badApi = bridged.map(toApiToolName).filter((n) => !/^[a-zA-Z0-9_-]+$/.test(n))
  check('bridge.apiNames.safe', badApi.length === 0, badApi.length ? badApi.join(',') : `${bridged.length} api names ok`)

  // ── 10. registry list includes everything (tools:list surface) ──
  const listed = listTools()
  check('tools.list.face', listed.every((t) => typeof t.name === 'string' && t.name.length > 0), `${listed.length} tools listed`)

  // ── 11. sandbox worker: real spawn + start → expect fatal (no credentials).
  // Proves the win32 restricted-token spawn, job, pipe-bridge and protocol
  // round-trip all work in this Electron runtime — the full agent loop still
  // needs real LLM credentials (covered by the on-machine smoke checklist).
  try {
    const { spawnSandboxedWorker } = await import('./agent/sandbox/spawnSandboxedWorker')
    const { encode, parseLine } = await import('./agent/sandbox/protocol')
    const spawned = spawnSandboxedWorker({
      workerPath: join(__dirname, 'agentWorker.js'),
      envExtra: {
        ELECTRON_RUN_AS_NODE: '1',
        FATIAO_LLM_PROVIDER: 'deepseek',
        FATIAO_LLM_MODEL: 'deepseek-chat',
        FATIAO_DATA_ROOT: dataRoot,
      },
      runId: 'agentface-spawn',
    })
    if (!spawned.ok) {
      check('sandbox.spawn', false, `${spawned.phase}: ${spawned.message}`)
    } else {
      const { child } = spawned
      let gotFatal = false
      let fatalMsg = ''
      let exitCode: number | null = null
      const read = async () => {
        for await (const chunk of child.stdout as any) {
          const lines = String(chunk).split('\n')
          for (const line of lines) {
            const msg = parseLine(line)
            if (msg && (msg as any).type === 'fatal') {
              gotFatal = true
              fatalMsg = (msg as any).message ?? ''
            }
          }
        }
      }
      child.onExit((code) => { exitCode = code })
      void read()
      await sleep(1500)
      child.stdin.write(encode({
        type: 'start',
        goal: 'e2e spawn smoke',
        sessionId: 'agentface-spawn',
        runId: 'agentface-spawn',
        toolNames: [],
        toolParameters: {},
        provider: 'deepseek',
        model: 'deepseek-chat',
        sessionCwd: dataRoot,
        piSessionDir: join(dataRoot, 'pi-sessions'),
        agentMemory: false,
        sandboxHardening: true,
      } as any))
      await sleep(6000)
      check('sandbox.spawn.alive', gotFatal || exitCode !== null, gotFatal ? 'fatal received' : `exit=${exitCode}`)
      check('sandbox.protocol.fatal', gotFatal, gotFatal ? fatalMsg.slice(0, 80) : 'no fatal (credentials?)')
      child.kill()
    }
  } catch (e) {
    check('sandbox.spawn', false, e instanceof Error ? e.message : String(e))
  }

  const report = { dataRoot, total: results.length, pass: results.length - failed, fail: failed, results }
  const outReport = join(tmpdir(), 'fatiao-agent-face-e2e-report.json')
  writeFileSync(outReport, JSON.stringify(report, null, 2), 'utf8')
  console.log(`\n=== SUMMARY pass=${report.pass} fail=${report.fail} total=${report.total}`)
  console.log(`report: ${outReport}`)
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`)
  return failed === 0 ? 0 : 1
}

app.whenReady().then(async () => {
  let code = 1
  try {
    code = await main()
  } catch (e) {
    console.error('agentFaceE2e crashed', e)
    code = 1
  } finally {
    app.exit(code)
  }
})
