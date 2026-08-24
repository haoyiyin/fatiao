#!/usr/bin/env node
/**
 * pluginRuntime approval selfcheck — run:
 *   node apps/desktop/src/main/pluginRuntime.approval.selfcheck.mjs
 *
 * Mirrors the REAL pluginRuntime.ts stage-resolution + input-mutex logic
 * verbatim (the module isn't imported here: its extensionless .ts imports
 * aren't resolved by plain node). The stage helper, spec-kind lookup, and the
 * withInputMutex wrapper below are copied from pluginRuntime.ts +
 * agent/inputMutex.ts so this stays a faithful contract test. The real TS is
 * separately compiled by `electron-vite build` in the same verify step.
 *
 * Coverage:
 *  - getPluginToolStage default 2 (unknown plugin / unknown tool / no manifest).
 *  - approval.stage===1 downgrades ONLY text/artifact → 1; http/retrieval
 *    are never downgraded.
 *  - inputMutex: invokePluginTool execution is serialized through withInputMutex
 *    ONLY when the manifest declares capabilities.inputMutex.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let failed = 0
const check = (cond, label) => {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

// ── verbatim copies from pluginRuntime.ts / pluginManifest.ts / agent/inputMutex.ts ──

function pluginsRoot(dataRoot) { return join(dataRoot, 'agent', 'plugins') }

function readPluginManifestFile(pluginDir) {
  const p = join(pluginDir, 'plugin.json')
  if (!existsSync(p)) return null
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

function readPluginToolSpecs(dataRoot, slug) {
  const path = join(pluginsRoot(dataRoot), slug, 'tools.json')
  if (!existsSync(path)) return []
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(raw.tools)) return []
    return raw.tools
  } catch { return [] }
}

function slugAndToolFromName(name) {
  const m = /^plugin\.([a-z0-9]+(?:-[a-z0-9]+)*)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(name)
  if (!m) return null
  return { slug: m[1], tool: m[2] }
}

function hasCapability(pluginDir, cap) {
  const manifest = readPluginManifestFile(pluginDir)
  return manifest?.capabilities?.[cap] === true
}

// exact copy of getPluginToolStage
function getPluginToolStage(name, dataRoot) {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return 2
  const pluginDir = join(pluginsRoot(dataRoot), parsed.slug)
  const manifest = readPluginManifestFile(pluginDir)
  if (manifest?.capabilities?.approval?.stage !== 1) return 2
  const spec = readPluginToolSpecs(dataRoot, parsed.slug).find((s) => s.name === parsed.tool)
  if (!spec) return 2
  return spec.kind === 'text' || spec.kind === 'artifact' ? 1 : 2
}

// exact copy of withInputMutex (+ tiny active-state flag for the wrap assertion)
let chain = Promise.resolve()
let mutexActive = false
async function withInputMutex(fn) {
  let release
  const gate = new Promise((r) => { release = r })
  const prev = chain
  chain = prev.then(() => gate)
  await prev
  try { mutexActive = true; return await fn() }
  finally { mutexActive = false; release() }
}

// exact mirror of invokePluginTool wrapper (mutex path) + inner (records under-mutex)
async function invokePluginTool(dataRoot, name, args) {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return { ok: false, message: `Invalid plugin tool name: ${name}` }
  const pluginDir = join(pluginsRoot(dataRoot), parsed.slug)
  const run = () => invokePluginToolInner(dataRoot, name, args)
  return hasCapability(pluginDir, 'inputMutex') ? withInputMutex(run) : run()
}

async function invokePluginToolInner(dataRoot, name, args) {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return { ok: false, message: `Invalid plugin tool name: ${name}` }
  return { ok: true, stage: getPluginToolStage(name, dataRoot), underMutex: mutexActive, args }
}

// ── temp dataRoot + packs ──
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-apr-'))
const root = pluginsRoot(dataRoot)
function mkPack(slug, capabilities, tools) {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
    id: slug, name: slug, version: '0.0.1', api: 2, bricks: ['tools'], capabilities,
  }))
  writeFileSync(join(dir, 'tools.json'), JSON.stringify({ tools }))
}

// stage-1 text tool
mkPack('s1text', { approval: { stage: 1 } }, [
  { name: 'say', description: 'd', kind: 'text', template: 'hi' },
])
// stage-1 BUT http kind → must stay stage 2 (never downgraded)
mkPack('s1http', { approval: { stage: 1 } }, [
  { name: 'fetch', description: 'd', kind: 'http', method: 'GET', url: 'https://x.test' },
])
// stage-1 BUT artifact kind → downgrades to 1
mkPack('s1art', { approval: { stage: 1 } }, [
  { name: 'write', description: 'd', kind: 'artifact', fileName: 'a.md', content: 'c' },
])
// no approval declaration → default stage 2 even for text
mkPack('s2text', {}, [
  { name: 'say', description: 'd', kind: 'text', template: 'hi' },
])
// retrieval kind with stage 1 → never downgraded
mkPack('s1ret', { approval: { stage: 1 }, retrieval: true }, [
  { name: 'kb', description: 'd', kind: 'retrieval' },
])
// inputMutex on
mkPack('mxon', { inputMutex: true }, [
  { name: 'say', description: 'd', kind: 'text', template: 'hi' },
])
// inputMutex off
mkPack('mxoff', {}, [
  { name: 'say', description: 'd', kind: 'text', template: 'hi' },
])

// ── stage resolution ──
check(getPluginToolStage('plugin.s1text.say', dataRoot) === 1, 'stage1 text tool → 1')
check(getPluginToolStage('plugin.s1art.write', dataRoot) === 1, 'stage1 artifact tool → 1')
check(getPluginToolStage('plugin.s1http.fetch', dataRoot) === 2, 'http never downgraded even when stage===1')
check(getPluginToolStage('plugin.s1ret.kb', dataRoot) === 2, 'retrieval never downgraded even when stage===1')
check(getPluginToolStage('plugin.s2text.say', dataRoot) === 2, 'no approval decl → default 2')
check(getPluginToolStage('plugin.unknown.tool', dataRoot) === 2, 'unknown plugin → default 2')
check(getPluginToolStage('plugin.s1text.missing', dataRoot) === 2, 'unknown tool within stage1 pack → default 2')

// ── mutex wrap ──
const rOn = await invokePluginTool(dataRoot, 'plugin.mxon.say', {})
check(rOn.ok && rOn.underMutex === true, 'inputMutex=true → execution wrapped in withInputMutex')

const rOff = await invokePluginTool(dataRoot, 'plugin.mxoff.say', {})
check(rOff.ok && rOff.underMutex === false, 'inputMutex=false → execution NOT wrapped')

rmSync(dataRoot, { recursive: true, force: true })
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
