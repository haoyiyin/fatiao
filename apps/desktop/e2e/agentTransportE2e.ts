import { app } from 'electron'
import { createServer } from 'http'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { appendDiag } from '../src/main/agent/agentDiag'
import { classifyAgentError, modelRetryDiagRow } from '../src/main/agent/agentErrors'

function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message) }

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-agent-transport-'))
  let requests = 0
  const server = createServer((req, res) => {
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
    requests++
    if (requests < 3) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
      setTimeout(() => res.destroy(), 10)
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: {"choices":[{"delta":{"content":"transport retry passed"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object', 'local SSE server failed to bind')
  const baseUrl = `http://127.0.0.1:${address.port}/v1`
  let exit = 0
  try {
    const { ModelRuntime, createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } = await import('@earendil-works/pi-coding-agent')
    const runtime = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath: join(root, 'models.json') })
    runtime.registerProvider('transport-e2e', {
      name: 'transport-e2e', baseUrl, apiKey: 'local-test', api: 'openai-completions',
      models: [{ id: 'drop-stream', name: 'drop-stream', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 4096, maxTokens: 256 }],
    })
    const model = runtime.getModel('transport-e2e', 'drop-stream')
    assert(model, 'local provider model missing')
    for (const enabled of [true, false]) {
      requests = 0
      const sessionId = `transport-${enabled ? 'retry' : 'negative'}`
      const manager = SessionManager.inMemory(root, { id: sessionId })
      const settings = SettingsManager.inMemory({ retry: { enabled, maxRetries: 2, baseDelayMs: 1 }, compaction: { enabled: false } })
      const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, noSkills: true, noExtensions: true, noContextFiles: true, noPromptTemplates: true, noThemes: true })
      await loader.reload()
      const { session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime, sessionManager: manager, settingsManager: settings, resourceLoader: loader, noTools: 'all' })
      const retryStarts: any[] = []
      let stopReason = ''
      session.subscribe((event: any) => {
        if (event.type === 'auto_retry_start') retryStarts.push(event)
        if (event.type === 'message_end' && event.message?.role === 'assistant') stopReason = event.message.stopReason ?? ''
        if (event.type === 'auto_retry_end') stopReason = event.success ? 'stop' : 'error'
      })
      try {
        await session.prompt('Reply exactly with one short sentence.')
        if (!stopReason) stopReason = session.getLastAssistantText() ? 'stop' : 'error'
      } catch { stopReason = 'error' }
      if (enabled) {
        assert(retryStarts.length === 2, `expected 2 auto retries, got ${retryStarts.length}`)
        assert(requests === 3, `expected 3 HTTP attempts, got ${requests}`)
        assert(stopReason !== 'error', `final stopReason=${stopReason}`)
        // The row comes from the SAME function both agent seats use, so this asserts the shape the
        // product writes, not a copy the harness made up.
        for (const event of retryStarts) appendDiag(root, modelRetryDiagRow(event, { sessionId, runId: sessionId }))
        const lines = readFileSync(join(root, 'logs', 'agent-diag.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
        const rows = lines.filter(row => row.phase === 'model.retry' && row.sessionId === sessionId)
        assert(rows.length === 2, 'retry diagnostic evidence missing')
        // A bare socket drop and an idle stall BOTH reach us as the single word `terminated`
        // (measured: undici fetch collapses UND_ERR_SOCKET and UND_ERR_BODY_TIMEOUT into
        // `TypeError: terminated` and pi-ai keeps only the message), so this leg must NOT
        // claim the drop was classified as a network failure. What it does assert is that the
        // production row-builder runs and carries the classifier's verdict + the raw text.
        assert(rows.every(row => typeof row.errorCode === 'string' && row.errorMessageRaw === 'terminated'), `retry row shape wrong: ${JSON.stringify(rows)}`)
        // #135's own transcript (the three-line one from the issue) is the case that IS separable.
        const issueTranscript = 'Connection error.\nConnection error.\nterminated'
        assert(classifyAgentError(issueTranscript).code === 'E_MODEL_NETWORK', `#135 transcript classified as ${classifyAgentError(issueTranscript).code}`)
      } else {
        assert(retryStarts.length === 0 && stopReason === 'error', `negative replay expected terminal error, retries=${retryStarts.length}, stopReason=${stopReason}`)
      }
      await session.dispose()
    }
    console.log('RESULT transport retry PASS; negative replay PASS')
  } catch (error) {
    exit = 1
    console.error('RESULT transport retry FAIL', error)
  } finally {
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
  app.exit(exit)
}

void main()
