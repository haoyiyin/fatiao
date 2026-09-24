// sandbox quick e2e: probe runSandboxedWorker end to end.
// workerHost owns egress — no manual egress proxy here.
import { app } from 'electron'
import { join } from 'path'
import { mkdirSync, readFileSync, existsSync } from 'fs'

const DR = process.env['FATIAO_DATA_ROOT'] || join(process.env['APPDATA'] || '', 'Fatiao')

app.whenReady().then(async () => {
  try {
    const { setModelAuthDataRoot } = await import('./agent/modelAuth')
    const { setSettingsDataRoot } = await import('./settings/store')
    const { setSessionsDataRoot } = await import('./session/store')
    const { registerSkillTools, registerPluginTools } = await import('./tools')
    const { registerCoreTools } = await import('./tools/adapters')
    const { registerFamilyToolsForTest } = await import('./tools/familyTools')
    const { registerArtifactImportTools } = await import('./tools/artifactImportTools')
    // CORE_TOOLS is the host half of the tool contract: the worker validates its
    // active list against this registry, so a missing registration aborts the
    // start payload ("No tool registered for schema: artifact.import") before a
    // single token is spent — this probe asserted nothing until it was added.
    // registerCoreTools also registers the skill + plugin tool families.
    registerCoreTools(() => null)
    registerArtifactImportTools()
    await registerFamilyToolsForTest()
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

    const { runSandboxedWorker } = await import('./agent/sandbox/workerHost')
    // HITL mirror: approval + ask-user host contexts on every path; no
    // todo/subagent contexts on the host (the worker runs its own).
    const { beginApprovalRunContext, endApprovalRunContext } = await import('./agent/approvalQueue')
    const { beginAskUserRunContext, endAskUserRunContext } = await import('./agent/askUserUi')
    const onEvent = (e: unknown) => console.log('EVENT', JSON.stringify(e).slice(0, 300))
    const sessionId = 'e2e-sbx-probe'
    const runId = 'e2e-sbx-probe'
    const ac = new AbortController()
    const hardStop = setTimeout(() => { console.log('PROBE TIMEOUT'); ac.abort(); app.exit(1) }, 9 * 60 * 1000)
    beginApprovalRunContext(sessionId, runId, onEvent, { approval: 'never' })
    beginAskUserRunContext(sessionId, runId, onEvent)
    const result = await runSandboxedWorker('用 bash 执行 echo sandbox-link-ok 并汇报输出（只做这一步，然后结束）。', {
      sessionId,
      runId,
      signal: ac.signal,
      modelOverride: override,
      permissionMode: { approval: 'never' },
      onEvent,
    })
    endApprovalRunContext(runId)
    endAskUserRunContext(sessionId)
    clearTimeout(hardStop)
    console.log('RESULT', result)
    app.exit(result.ok ? 0 : 1)
  } catch (e) {
    console.error('PROBE CRASH', e instanceof Error ? e.message : String(e))
    app.exit(1)
  }
})
