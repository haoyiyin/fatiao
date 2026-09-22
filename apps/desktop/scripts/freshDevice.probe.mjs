// freshDevice.probe.mjs — "new device" simulation for the decisions pack.
//
// Takes the bytes the workshop item actually ships, drops them into an empty data
// root, runs the first-use install and then the check gate, and reports the phase
// sequence. Any `python-download` / `model-download` phase (or a log line that says
// downloading) means the user has to fetch something after subscribing — the thing
// "subscribe and it works" is supposed to rule out.
//
//   node apps/desktop/scripts/freshDevice.probe.mjs
//   FATIAO_DECISIONS_ITEM=<dir>   staged item to use (default ~/fatiao-decisions-workshop/decisions)
//
// Exit 0 = the pack installs and loads with no network, 1 = it needed the network,
// 2 = it could not finish.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const ITEM = process.env.FATIAO_DECISIONS_ITEM || join(homedir(), 'fatiao-decisions-workshop', 'decisions')

const root = mkdtempSync(join(tmpdir(), 'decisions-fresh-'))
const pack = join(root, 'agent', 'plugins', 'decisions')
mkdirSync(dirname(pack), { recursive: true })
cpSync(ITEM, pack, { recursive: true, clone: true }) // clonefile: fast on APFS
// Optional: pin the pack's config (e.g. {\"hf-endpoint\":\"http://127.0.0.1:9\"}) so a probe
// run reveals *whether* it would fetch the model without actually downloading 646 MB.
if (process.env.FATIAO_DECISIONS_PROBE_CONFIG) {
  writeFileSync(join(pack, 'config.json'), process.env.FATIAO_DECISIONS_PROBE_CONFIG)
  console.log('pinned config:', process.env.FATIAO_DECISIONS_PROBE_CONFIG)
}
process.env.FATIAO_DATA_ROOT = root

console.log(`item : ${ITEM}`)
console.log(`root : ${root}`)
console.log('bundled:', JSON.stringify({
  runtime: existsSync(join(pack, 'runtime')) ? readdirSync(join(pack, 'runtime')) : [],
  wheels: existsSync(join(pack, 'wheels')) ? readdirSync(join(pack, 'wheels')).length : 0,
  model: existsSync(join(pack, 'models', 'laya-multilingual-fp16', 'model.onnx')),
  tokenizer: existsSync(join(pack, 'models', 'laya-multilingual-fp16', 'tokenizer', 'tokenizer.json')),
}))

const tools = new Map()
const bridge = {
  registerTool: (name, fn) => tools.set(name, fn),
  registerIpcChannel: () => {},
  registerService: () => {},
  registerRetrieval: () => {},
  require: async () => {
    throw new Error('no host modules')
  },
  host: { call: async () => ({}) },
  onLifecycle: () => {},
}
const backend = await import(new URL(`file://${join(pack, 'backend.js')}`).href)
await backend.register(bridge)
const status = tools.get('status')

const phases = new Set()
const logs = []
const t0 = Date.now()
let last = null

const before = await status({ action: 'state' })
console.log(`before install: ${before.status} (runtime=${before.runtime} model=${before.model})`)

await status({ action: 'install' })
for (let i = 0; i < 360; i++) {
  await new Promise((r) => setTimeout(r, 500))
  const st = await status({ action: 'state' })
  last = st
  if (st.status) phases.add(st.status)
  if (st.log && st.log !== last?.log) logs.push(st.log)
  if (['ready', 'stopped', 'error', 'not-installed', 'awaiting-content'].includes(st.status) && i > 2) break
  if (st.status === 'error') break
}
const installSeconds = (Date.now() - t0) / 1000
console.log(`after install : ${last?.status} — phases: ${[...phases].join(' → ')} (${installSeconds.toFixed(1)}s)`)

const check = await status({ action: 'check' })
console.log(`check gate    : ${check.status}${check.loadSeconds ? ` (load ${check.loadSeconds}s, providers ${check.providers})` : ''}${check.error ? ` — ${check.error}` : ''}`)

const all = [String(check.log || ''), ...logs.map((l) => String(l))].join('\n')
const dl = all.split('\n').filter((l) => /downloading|download \d|python-download|model-download/i.test(l))
const bundledUsed = all.split('\n').filter((l) => /using bundled|bundled python runtime|--no-index|find-links/i.test(l))
for (const l of dl) console.log('   download>', l.trim().slice(0, 150))
for (const l of bundledUsed.slice(0, 4)) console.log('   bundled >', l.trim().slice(0, 150))

let code = 0
if (phases.has('awaiting-content')) {
  console.log('\nRESULT: code-only copy — deferred to the content sync (no network, as intended)')
} else if (dl.length || phases.has('python-download') || phases.has('model-download')) {
  console.log('\nRESULT: needed the network (see download lines above)')
  code = 1
} else if (check.status !== 'ok') {
  console.log('\nRESULT: no download seen, but the check gate did not pass')
  code = 2
} else {
  console.log('\nRESULT: installs and loads offline — subscribe and it works')
}
try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch { /* worker may still hold the runtime */ }
process.exit(code)
