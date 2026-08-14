// sandbox worker direct-observation smoke: spawn worker, send a real start
// payload (real LLM), print every worker message line to see where it stalls.
import { app } from 'electron'
import { join } from 'path'
import { homedir } from 'os'
import { mkdirSync } from 'fs'

const DR = process.env['FATIAO_DATA_ROOT'] || join(process.env['APPDATA'] || '', 'Fatiao')

app.whenReady().then(async () => {
  try {
    const { setModelAuthDataRoot } = await import('./agent/modelAuth')
    const { setSettingsDataRoot } = await import('./settings/store')
    const { setSessionsDataRoot } = await import('./session/store')
    const { listBridgedToolNames } = await import('./agent/piTools')
    const { parametersForRegistry } = await import('./agent/toolTypebox')
    const { getTool } = await import('./tools/registry')
    const { registerCoreTools, registerFileSearchTools, registerBrowserTools, registerKnowledgeTools, registerOfficeTools } = await import('./tools')
    registerCoreTools(() => null)
    registerFileSearchTools()
    registerBrowserTools()
    registerKnowledgeTools()
    registerOfficeTools()
    const { startEgressProxy } = await import('./agent/sandbox/egressProxy')
    const { spawnSandboxedWorker } = await import('./agent/sandbox/spawnSandboxedWorker')
    const { encode, parseLine } = await import('./agent/sandbox/protocol')
    const { resolvePiSessionDir } = await import('./agent/piSessionStore')
    const { resolveSessionCwd } = await import('./session/store')

    setModelAuthDataRoot(DR)
    setSettingsDataRoot(DR)
    setSessionsDataRoot(DR)
    process.env['PI_CODING_AGENT_DIR'] = join(DR, 'agent')
    mkdirSync(join(DR, 'workspace'), { recursive: true })

    const llmHosts = ['192.0.2.1:20128']
    const egress = await startEgressProxy(llmHosts, DR)
    console.log('proxy on', egress.port, 'allowlist', llmHosts.join(','))

    const sessionId = 'e2e-sbx-probe'
    const sessionCwd = resolveSessionCwd(sessionId, DR)
    const toolNames = listBridgedToolNames()
    const toolParameters: Record<string, unknown> = {}
    for (const apiName of toolNames) {
      toolParameters[apiName] = parametersForRegistry(apiName.replace(/_/, '.'))
    }

    const spawned = spawnSandboxedWorker({
      workerPath: join(__dirname, 'agentWorker.js'),
      envExtra: { ELECTRON_RUN_AS_NODE: '1', FATIAO_LLM_PROVIDER: 'custom_0a7cb256-6c0e-4b24-85c3-c9f696f530ea', FATIAO_LLM_MODEL: 'deepseek-v4-flash', FATIAO_DATA_ROOT: DR },
      runId: 'e2e-sbx-probe',
    })
    if (!spawned.ok) { console.log('SPAWN FAIL', spawned.phase, spawned.message); app.exit(1); return }
    const { child } = spawned
    console.log('spawned pid', child.pid)

    const t0 = Date.now()
    const read = async () => {
      for await (const chunk of child.stdout as any) {
        for (const line of String(chunk).split('\n')) {
          const m = parseLine(line)
          if (m) console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] WORKER`, JSON.stringify(m).slice(0, 300))
        }
      }
      console.log('worker stdout closed')
    }
    void read()
    child.stderr?.on('data', (c: Buffer) => process.stderr.write(`[worker-stderr] ${c.toString('utf8')}`))

    await new Promise((r) => setTimeout(r, 1000))
    child.stdin.write(encode({
      type: 'start',
      goal: '用 bash 执行 echo sandbox-link-ok 并汇报输出（只做这一步，然后结束）。',
      sessionId,
      runId: 'e2e-sbx-probe',
      toolNames,
      toolParameters,
      provider: 'custom_0a7cb256-6c0e-4b24-85c3-c9f696f530ea',
      model: 'deepseek-v4-flash',
      sessionCwd,
      piSessionDir: resolvePiSessionDir(sessionCwd),
      agentMemory: true,
      sandboxHardening: true,
      networkAllowlist: llmHosts,
      proxyPort: egress.port,
      initialTodoState: undefined,
    } as any))

    const hardStop = setTimeout(() => { console.log('PROBE TIMEOUT — still stuck'); child.kill(); app.exit(1) }, 9 * 60 * 1000)
    child.onExit((code) => { console.log('worker exited', code); clearTimeout(hardStop); app.exit(0) })
  } catch (e) {
    console.error('PROBE CRASH', e instanceof Error ? e.message : String(e))
    app.exit(1)
  }
})
