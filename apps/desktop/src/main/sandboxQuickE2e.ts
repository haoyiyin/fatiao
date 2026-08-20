// sandbox quick e2e: probe runViaRpc({ sandbox:true }) end to end.
// rpcSpawn owns egress — no manual egress proxy here.
import { app } from 'electron'
import { join } from 'path'
import { mkdirSync, readFileSync, existsSync } from 'fs'

const DR = process.env['FATIAO_DATA_ROOT'] || join(process.env['APPDATA'] || '', 'Fatiao')

app.whenReady().then(async () => {
  try {
    const { setModelAuthDataRoot } = await import('./agent/modelAuth')
    const { setSettingsDataRoot } = await import('./settings/store')
    const { setSessionsDataRoot } = await import('./session/store')
    const { registerCoreTools, registerFileSearchTools, registerBrowserTools, registerKnowledgeTools, registerOfficeTools } = await import('./tools')
    registerCoreTools(() => null)
    registerFileSearchTools()
    registerBrowserTools()
    registerKnowledgeTools()
    registerOfficeTools()
    setModelAuthDataRoot(DR)
    setSettingsDataRoot(DR)
    setSessionsDataRoot(DR)
    process.env['PI_CODING_AGENT_DIR'] = join(DR, 'agent')
    mkdirSync(join(DR, 'workspace'), { recursive: true })

    let override: { providerId: string; modelId: string } | undefined
    try {
      const raw = JSON.parse(readFileSync(join(DR, 'settings.json'), 'utf8'))
      const meta = (raw.customModels ?? []).find((m: any) => m.id === raw.llmProvider)
      override = { providerId: raw.llmProvider, modelId: meta?.modelId || raw.llmModel }
    } catch { /* probe without override */ }

    const { runViaRpc } = await import('./agent/rpc/rpcHost')
    const ac = new AbortController()
    const hardStop = setTimeout(() => { console.log('PROBE TIMEOUT'); ac.abort(); app.exit(1) }, 9 * 60 * 1000)
    const result = await runViaRpc({
      sessionId: 'e2e-sbx-probe',
      runId: 'e2e-sbx-probe',
      goal: '用 bash 执行 echo sandbox-link-ok 并汇报输出（只做这一步，然后结束）。',
      signal: ac.signal,
      sandbox: true,
      modelOverride: override,
      onEvent: (e) => console.log('EVENT', JSON.stringify(e).slice(0, 300)),
    })
    clearTimeout(hardStop)
    console.log('RESULT', result)
    app.exit(result.ok ? 0 : 1)
  } catch (e) {
    console.error('PROBE CRASH', e instanceof Error ? e.message : String(e))
    app.exit(1)
  }
})
