import { registerHooks } from 'node:module'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const RUN = await mkdtemp(join(tmpdir(), 'probe-dispatch-'))
const ROOT = join(RUN, 'root')
await mkdir(join(ROOT, 'agent'), { recursive: true })
const stub = join(RUN, 'electron.mjs')
await writeFile(stub, [
  'export const ipcMain = { handle() {}, removeHandler() {}, on() {} }',
  'export class BrowserWindow { static getAllWindows() { return [] } static fromWebContents() { return null } }',
  `export const app = { getPath: () => ${JSON.stringify(RUN)}, getName: () => "probe", isPackaged: false, getAppPath: () => ${JSON.stringify(RUN)}, on() {}, whenReady: async () => {} }`,
  'export const dialog = {}', 'export const shell = { openExternal() {} }',
  'export const nativeTheme = { on() {}, shouldUseDarkColors: false }',
  'export default { ipcMain, BrowserWindow, app, dialog, shell, nativeTheme }',
].join('\n'), 'utf8')
const SRC = '/home/user/fatiao-plugin-mcp/apps/desktop/src/main'
const TREE = pathToFileURL('/home/user/fatiao-plugin-mcp/apps/desktop/src').href
registerHooks({ resolve(spec, ctx, next) {
  if (spec === 'electron') return { url: pathToFileURL(stub).href, shortCircuit: true }
  if ((spec.startsWith('./') || spec.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(spec) && typeof ctx.parentURL === 'string' && ctx.parentURL.startsWith(TREE + '/'))
    return next(spec + '.ts', ctx)
  return next(spec, ctx)
}})

process.env.FATIAO_DATA_ROOT = ROOT
process.env.FATIAO_AGENT_MODE = 'agent'

const settings = await import(SRC + '/settings/store.ts')
settings.setSettingsDataRoot(ROOT)
const sess = await import(SRC + '/session/store.ts')
if (typeof sess.setSessionsDataRoot === 'function') sess.setSessionsDataRoot(ROOT)
const modelAuth = await import(SRC + '/agent/modelAuth.ts')
modelAuth.setModelAuthDataRoot(ROOT)
const bridge = await import(SRC + '/agent/bridgePolicy.ts')
bridge.setBridgeDataRoot(ROOT)

// fake provider: local SSE server
const seen = []
const server = createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8')
    let parsed
    try { parsed = JSON.parse(body) } catch { parsed = {} }
    seen.push({ url: req.url, tools: (parsed.tools ?? []).map((t) => t?.function?.name ?? t?.name).filter(Boolean) })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n')
    res.write('data: {"choices":[{"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\n')
    res.end('data: [DONE]\n\n')
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const baseUrl = `http://127.0.0.1:${port}/v1`

const custom = await import(SRC + '/agent/customModels/store.ts')
const up = await custom.upsertCustomModel({ name: 'agentready-fake', baseUrl, modelId: 'fake-1', apiKey: 'local-test' })
console.log('upsert:', JSON.stringify(up).slice(0, 200))
const id = up?.value?.model?.id
process.env.FATIAO_LLM_PROVIDER = id
process.env.FATIAO_LLM_MODEL = 'fake-1'

const store = await import(SRC + '/mcp/store.ts')
store.writeMcpServers(ROOT, [{ id: 's1', name: 'probe', enabled: true, transport: 'stdio', command: process.execPath,
  args: ['-e', `
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")
    let buf = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\\n")) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue
      const m = JSON.parse(line); if (m.id === undefined) continue
      if (m.method === "initialize") setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "p", version: "0" } } }), 1500)
      else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo", description: "e", inputSchema: { type: "object", properties: {} } }] } })
      else send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ok" }] } }) } })
    process.stdin.on("end", () => process.exit(0))
  `] }])

const runtime = await import(SRC + '/mcp/runtime.ts')
const agentIpc = await import(SRC + '/agentIpc.ts')
const { runAgentGoal } = await import(SRC + '/agent/runAgentGoal.ts')
agentIpc.registerAgentIpc(() => null, { locale: () => 'en' })
runtime.startMcpRuntime(ROOT)
const t0 = Date.now()
const res = await runAgentGoal({ sessionId: 'probe-dispatch-1', goal: 'say pong' })
console.log('ELAPSED', Date.now() - t0)
console.log('RESULT', JSON.stringify(res).slice(0, 300))
console.log('REQUESTS', seen.length, JSON.stringify(seen.map((s) => ({ url: s.url, mcp: s.tools.filter((n) => n.startsWith('mcp__')) }))))
server.close()
await runtime.shutdownMcpRuntime()
process.exit(0)
