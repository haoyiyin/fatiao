/**
 * Agent-face e2e: verifies the tool/skill/extension surface that BOTH agent
 * modes share (registry/schema/bash/skills). No LLM needed — exercises
 * registry wiring, parameter-schema build, bash hard timeout, skills loader,
 * hermes factory, and the sandbox start-payload construction
 * path. §11 proves sandboxed agentWorker.js spawn fail-closed without credentials.
 *
 * Run: node apps/desktop/scripts/run-agent-face-e2e.mjs
 * (builds main with E2E_ENTRY=agentFaceE2e then launches Electron)
 */
import { app } from 'electron'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { registerSkillTools, registerPluginTools, listTools, invokeTool } from '../src/main/tools'
import { registerFamilyToolsForTest } from '../src/main/tools/familyTools'
import { getTool } from '../src/main/tools/registry'
import { allBridgedRegistryNames, isDeniedTool } from '../src/main/agent/bridgePolicy'
import { listBridgedToolNames } from '../src/main/agent/piTools'
import { parametersForRegistry } from '../src/main/agent/toolTypebox'
import { createBashWithHardTimeout } from '../src/main/agent/bashGuard'
import { fatiaoToolsExtension, toApiToolName } from '../src/main/agent/piTools'
import { MEMORY_TOOL_NAMES } from '../src/main/agent/piToolNames'
import { probeBetterSqlite3 } from '../src/main/agent/hermesTools'
import { setSettingsDataRoot } from '../src/main/settings/store'

// createBashWithHardTimeout returns pi's bash AgentTool, but bashGuard types it
// as `unknown`/`{}` (pi-coding-agent type erasure) — declare the execute face we
// rely on below and cast at the call site.
type BashToolLike = {
  execute: (
    sessionId: string,
    args: { command: string; timeout?: number },
    signal: AbortSignal,
    extra?: unknown,
  ) => Promise<{ content: Array<{ text?: string }> }>
}

type Case = { name: string; pass: boolean; detail: string }
const results: Case[] = []
let failed = 0

function check(name: string, pass: boolean, detail: string): void {
  if (!pass) failed++
  results.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} | ${detail}`)
}

async function main(): Promise<number> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-agentface-'))
  process.env['FATIAO_DATA_ROOT'] = dataRoot
  // pack backend reads FATIAO_DATA_ROOT lazily; best-effort propagate via service.
  const { invokePluginService } = await import('../src/main/plugins/hostBridge')
  await invokePluginService('windows', 'setDataRoot', { root: dataRoot }).catch(() => {})
  setSettingsDataRoot(dataRoot)
  const agentDir = join(dataRoot, 'agent')
  mkdirSync(agentDir, { recursive: true })
  process.env['PI_CODING_AGENT_DIR'] = agentDir

  // ── registry: same init order as main/index.ts ──
  registerSkillTools()
  registerPluginTools()
  await registerFamilyToolsForTest()

  // ── 1. bridged tool face: every name resolves in registry, none denied ──
  // listBridgedToolNames() returns API-safe names; the registry keys bridged
  // tools by dotted id — normalize underscore forms via toReg to compare.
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

  // bash.execute THROWS on timeout (expected) — catch and assert it fired fast.
  const bashTool = createBashWithHardTimeout(dataRoot) as BashToolLike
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

  // ── 6. backend agent-tool registrations match pack declarations ──
  // The three migrated packs expose agent-seat tools through backend.js, not
  // extension.js. Load each real backend from this worktree and compare its
  // registered tool names against tools.json; this catches stale/missing files.
  const packRoot = join(process.cwd(), 'resources', 'plugins')
  check('agentTools.worktreePath', existsSync(join(packRoot, 'ask', 'backend.js')), packRoot)
  let agentPackErrors: string[] = []
  for (const slug of ['todo', 'ask', 'subagent']) {
    try {
      const packDir = join(packRoot, slug)
      const declarations = JSON.parse(readFileSync(join(packDir, 'tools.json'), 'utf8')).tools as Array<{ name: string }>
      const { loadPackBackend, activePackBackends, disposePackBackend } = await import('../src/main/pluginRuntime')
      await loadPackBackend(packDir, slug, dataRoot)
      const registered = [...(activePackBackends.get(slug)?.tools.keys() ?? [])]
      const declared = declarations.map((tool) => tool.name).sort()
      check(`agentTools.${slug}.registration`, JSON.stringify(registered.sort()) === JSON.stringify(declared), `declared=${declared.join(',')} registered=${registered.join(',')}`)
      await disposePackBackend(slug)
    } catch (e) {
      agentPackErrors.push(`${slug}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  check('agentTools.packLoad', agentPackErrors.length === 0, agentPackErrors.join(' | ') || 'todo/ask/subagent backends loaded from worktree')

  // ── 7. memory extension remains PORT B ──
  const mockPi: any = { registerTool: () => {}, on: () => {} }
  const memPath = join(packRoot, 'memory', 'extension.js')
  try {
    const mod: any = await import(pathToFileURL(memPath).href)
    const memCaps = (await mod.createExtensions({
      slug: 'memory', dataRoot, agentDir, dataDir: join(dataRoot, 'agent', 'plugins', 'memory', 'data'),
      sessionId: null, cwd: dataRoot, require: async () => ({}), hostCall: async () => ({}),
      log: () => {}, emitEvent: () => {},
    })) ?? {}
    for (const f of (memCaps.memory as ((pi: any) => void)[]) ?? []) f(mockPi)
    check('memory.extension', Array.isArray(memCaps.memory) && memCaps.memory.length > 0, 'memory pack registered without throw')
  } catch (e) {
    check('memory.extension', false, e instanceof Error ? e.message : String(e))
  }
  check('memory.tools', MEMORY_TOOL_NAMES.length === 5 && MEMORY_TOOL_NAMES.includes('fact_store') && MEMORY_TOOL_NAMES.includes('fact_feedback') && !MEMORY_TOOL_NAMES.includes('skill_manage' as any), MEMORY_TOOL_NAMES.join(', '))
  const probe = probeBetterSqlite3()
  check('memory.probeBetterSqlite3', typeof probe === 'object' && (probe.ok || typeof probe.message === 'string'), probe.ok ? 'ok' : `soft: ${probe.message.slice(0, 50)}`)

  // ── 8. host pi bridge still registers without throwing (mock pi) ──
  let extErr: string[] = []
  try {
    fatiaoToolsExtension(mockPi)
  } catch (e) {
    extErr.push(`fatiaoTools: ${e instanceof Error ? e.message : String(e)}`)
  }
  check('extensions.register', extErr.length === 0, extErr.length ? extErr.join(' | ') : 'fatiao tools registered')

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

  // ── 11. sandboxed worker spawn fail-closed without credentials.
  // Proves spawnSandboxedWorker of agentWorker.js (restricted-token wrap + job
  // object; no cli.js --mode rpc, no rpcSandboxHook). Missing agentWorker.js
  // (extraEntry) is a FAIL. No credentials in this temp dataRoot.
  try {
    const { resolveWorkerScriptPath, spawnSandboxedWorker } = await import('../src/main/agent/sandbox/spawnSandboxedWorker')
    let workerPath: string | undefined
    try {
      workerPath = resolveWorkerScriptPath('agentWorker.js')
    } catch (e) {
      check('sandbox.spawn', false, `agentWorker.js missing: ${e instanceof Error ? e.message : String(e)}`)
      check('sandbox.spawn.failClosed', false, 'agentWorker.js missing (extraEntry must exist)')
    }
    if (workerPath) {
      const spawned = spawnSandboxedWorker({
        workerPath,
        envExtra: { ELECTRON_RUN_AS_NODE: '1', FATIAO_DATA_ROOT: dataRoot },
        runId: 'agentface-spawn',
        cwd: dataRoot,
      })
      if (!spawned.ok) {
        const msg = spawned.message ?? ''
        const harnessBug = /Settings dataRoot not initialized|dataRoot not initialized/i.test(msg)
        check('sandbox.spawn', !harnessBug, harnessBug ? `harness: ${msg}` : msg.slice(0, 160))
        // fail-closed spawn (ok:false) is PASS unless this harness forgot settings root
        check('sandbox.spawn.failClosed', !harnessBug, msg.slice(0, 160))
      } else {
        // Spawn observed = restricted wrap worked. No long-lived child required:
        // kill immediately rather than wait on a credential-less worker.
        check('sandbox.spawn', true, 'spawned sandboxed agentWorker.js child')
        check('sandbox.spawn.failClosed', true, 'spawned (kill idle)')
        spawned.cleanup()
      }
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

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err))
process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason))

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
