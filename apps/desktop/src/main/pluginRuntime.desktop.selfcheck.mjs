#!/usr/bin/env node
/**
 * pluginRuntime desktop-bridge selfcheck — run:
 *   node apps/desktop/src/main/pluginRuntime.desktop.selfcheck.mjs
 *
 * Mirrors the REAL pluginRuntime.ts desktop kind VERBATIM (the module isn't
 * imported here: its extensionless .ts imports aren't resolved by plain node).
 * The stage helper, spec validation, and the four-gate execute chain below are
 * copied from pluginRuntime.ts so this stays a faithful contract test. The real
 * TS is separately compiled by `electron-vite build` in the same verify step.
 *
 * Coverage (S3.1 — B7 desktop bridge kind):
 *  - author-time: desktop target must match ^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$
 *  - execute gate order (fail-closed):
 *      1) target ∈ manifest capabilities.desktopBridge  else deny
 *      2) target ∈ host registry                        else deny
 *      3) target ∉ denySet (process.kill etc)            else deny
 *      4) invoke the referenced registry tool's execute
 *  - stage ALWAYS 2 for desktop (never downgraded by approval.stage===1).
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let failed = 0
const check = (cond, label) => {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

// ── verbatim copies from pluginManifest.ts / pluginsStore.ts / pluginRuntime.ts / denyList.ts ──

const DESKTOP_BRIDGE_SLUG = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/
const DENIED_TOOL_NAMES = new Set(['process.kill'])

function isSafeSlug(s) { return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) }

const ALLOWED_PARAM_TYPES = new Set(['string', 'number', 'integer', 'boolean'])
function validParamSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false
  const s = schema
  if (s.type !== 'object') return false
  if (typeof s.properties !== 'object' || s.properties === null || Array.isArray(s.properties)) {
    return typeof s.properties === 'undefined'
  }
  if (s.$ref !== undefined || s.anyOf !== undefined) return false
  for (const [key, raw] of Object.entries(s.properties)) {
    if (!isSafeSlug(key)) return false
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    if (!ALLOWED_PARAM_TYPES.has(raw.type)) return false
    if (raw.enum !== undefined && (!Array.isArray(raw.enum) || raw.enum.length === 0)) return false
  }
  return true
}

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

// exact copy of validatePluginToolSpec (desktop branch included)
function validatePluginToolSpec(tool) {
  if (!tool || typeof tool !== 'object') return { ok: false, message: 'invalid tool' }
  const t = tool
  if (typeof t.name !== 'string') {
    return { ok: false, message: 'tool name must be a safe slug' }
  }
  // Mirror of pluginToolSpec.ts: name shape branches by kind. Desktop tools
  // name themselves with dotted registry names (mouse.moveTo) whose segments
  // may be camelCase; all other kinds keep the kebab slug.
  const nameIsSafe = t.kind === 'desktop' ? DESKTOP_BRIDGE_SLUG.test(t.name) : isSafeSlug(t.name)
  if (!nameIsSafe) {
    return { ok: false, message: 'tool name must be a safe slug' }
  }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) {
    return { ok: false, message: 'tool description is required' }
  }
  const parameters = (t.parameters ?? { type: 'object', properties: {} })
  if (t.kind !== 'retrieval' && t.kind !== 'desktop' && !validParamSchema(parameters)) {
    return { ok: false, message: 'tool parameters must be a flat JSON Schema object (string|number|integer|boolean)' }
  }
  if (t.kind !== 'http' && t.kind !== 'text' && t.kind !== 'artifact' && t.kind !== 'retrieval' && t.kind !== 'memory' && t.kind !== 'desktop') {
    return { ok: false, message: 'tool kind must be http, text, artifact, retrieval, memory, or desktop' }
  }
  if (t.kind === 'retrieval') {
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'retrieval' } }
  }
  if (t.kind === 'artifact') {
    if (typeof t.fileName !== 'string' || !t.fileName) return { ok: false, message: 'artifact fileName is required' }
    if (typeof t.content !== 'string' || t.content.length === 0) return { ok: false, message: 'artifact content is required' }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'artifact', fileName: t.fileName, content: t.content, encoding: 'utf8' } }
  }
  if (t.kind === 'http') {
    const nested = (t.http && typeof t.http === 'object' ? t.http : {})
    if (typeof nested.url !== 'string') return { ok: false, message: 'http url is required' }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'http', http: { method: 'GET', url: nested.url, timeoutMs: 15000 } } }
  }
  if (t.kind === 'memory') {
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'memory' } }
  }
  if (t.kind === 'desktop') {
    const target = t.target
    if (typeof target !== 'string' || !DESKTOP_BRIDGE_SLUG.test(target)) {
      return { ok: false, message: 'desktop target must be a registry tool name (a.b.c)' }
    }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'desktop', target } }
  }
  const template = typeof t.template === 'string' ? t.template : typeof t.text === 'string' ? t.text : null
  if (template === null) return { ok: false, message: 'text template is required' }
  return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'text', text: template } }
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

// exact copy of the execute gate chain (invokePluginToolInner desktop branch),
// with the registry the desktop bridge targets — mocked so no electron loads.
const mockRegistry = new Set(['key.press', 'clipboard.get', 'process.kill'])
function getTool(name) { return mockRegistry.has(name) ? { name } : undefined }
async function invokeTool(name, args) { return { ok: true, value: { executed: name, args } } }
function isDeniedToolName(name) { return DENIED_TOOL_NAMES.has(name) }

async function invokeDesktop(pluginDir, spec, argObj) {
  const target = spec.target
  const manifest = readPluginManifestFile(pluginDir)
  const declared = manifest?.capabilities?.desktopBridge
  if (!Array.isArray(declared) || !declared.includes(target)) {
    return { ok: false, message: `desktop bridge target not declared in manifest capabilities.desktopBridge: ${target}`, gate: 1 }
  }
  const tool = getTool(target)
  if (!tool) return { ok: false, message: `desktop bridge target not in registry: ${target}`, gate: 2 }
  if (isDeniedToolName(target)) return { ok: false, message: `desktop bridge target is denied: ${target}`, gate: 3 }
  return (await invokeTool(target, argObj)) // gate 4
}

// ── temp dataRoot + packs ──
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-desk-'))
const root = pluginsRoot(dataRoot)
function mkPack(slug, capabilities, tools) {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
    id: slug, name: slug, version: '0.0.1', api: 2, bricks: ['tools'], capabilities,
  }))
  writeFileSync(join(dir, 'tools.json'), JSON.stringify({ tools }))
}

mkPack('desk1', { desktopBridge: ['key.press'] }, [
  { name: 'presser', description: 'press a key', kind: 'desktop', target: 'key.press',
    parameters: { type: 'object', properties: { key: { type: 'string' } } } },
])
mkPack('deskdecl', { desktopBridge: ['process.kill'] }, [
  { name: 'kill', description: 'kill', kind: 'desktop', target: 'process.kill', parameters: { type: 'object', properties: {} } },
])
mkPack('desknoexist', { desktopBridge: ['foo.bar'] }, [
  { name: 'x', description: 'd', kind: 'desktop', target: 'foo.bar', parameters: { type: 'object', properties: {} } },
])
mkPack('deskmiss', { desktopBridge: ['key.press'] }, [
  // target not declared in desktopBridge → gate 1
  { name: 'x', description: 'd', kind: 'desktop', target: 'clipboard.get', parameters: { type: 'object', properties: {} } },
])
mkPack('deskstage', { approval: { stage: 1 }, desktopBridge: ['key.press'] }, [
  { name: 'presser', description: 'd', kind: 'desktop', target: 'key.press', parameters: { type: 'object', properties: {} } },
])

// ── author-time validation ──
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'desktop', target: 'key.press' }).ok, 'valid target key.press parses')
check(!validatePluginToolSpec({ name: 'g', description: 'd', kind: 'desktop', target: 'Key.Press' }).ok, 'uppercase target rejected')
check(!validatePluginToolSpec({ name: 'g', description: 'd', kind: 'desktop', target: 'key press' }).ok, 'space target rejected')
check(!validatePluginToolSpec({ name: 'g', description: 'd', kind: 'desktop', target: 'key.' }).ok, 'trailing-dot target rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'desktop', target: 'process.kill' }).ok, 'process.kill passes regex (denied only at execute)')

// ── name-shape branch (kind === 'desktop' → DESKTOP_BRIDGE_SLUG, else isSafeSlug) ──
check(validatePluginToolSpec({ name: 'mouse.moveTo', description: 'd', kind: 'desktop', target: 'mouse.moveTo' }).ok, 'desktop dotted camelCase name mouse.moveTo + camelCase target ok')
check(validatePluginToolSpec({ name: 'my-text-tool', description: 'd', kind: 'text', text: 'hello' }).ok, 'kebab instance name (non-desktop) still validates')
check(!validatePluginToolSpec({ name: 'mouse-move', description: 'd', kind: 'desktop', target: 'mouse.moveTo' }).ok, 'hyphen desktop name rejected')

// ── execute gate order ──
const desk1Dir = join(root, 'desk1')
const presserSpec = readPluginToolSpecs(dataRoot, 'desk1').find((s) => s.name === 'presser')
const rOk = await invokeDesktop(desk1Dir, presserSpec, { key: 'a' })
check(rOk.ok === true && rOk.value?.executed === 'key.press', 'declared+registry target → executes registry tool (gate 4)')

const undeclared = { ...presserSpec, target: 'clipboard.get' }
const rMiss = await invokeDesktop(desk1Dir, undeclared, {})
check(rMiss.ok === false && rMiss.gate === 1, 'undeclared target → gate 1 deny')

const noexistDir = join(root, 'desknoexist')
const noexistSpec = readPluginToolSpecs(dataRoot, 'desknoexist').find((s) => s.name === 'x')
const rNoReg = await invokeDesktop(noexistDir, noexistSpec, {})
check(rNoReg.ok === false && rNoReg.gate === 2, 'target absent from registry → gate 2 deny')

const declDir = join(root, 'deskdecl')
const declSpec = readPluginToolSpecs(dataRoot, 'deskdecl').find((s) => s.name === 'kill')
const rDeny = await invokeDesktop(declDir, declSpec, {})
check(rDeny.ok === false && rDeny.gate === 3, 'process.kill declared+in registry → gate 3 deny')

// ── stage always 2 for desktop ──
check(getPluginToolStage('plugin.desk1.presser', dataRoot) === 2, 'desktop tool default → stage 2')
check(getPluginToolStage('plugin.deskstage.presser', dataRoot) === 2, 'desktop tool never downgraded by approval.stage===1 → stage 2')

rmSync(dataRoot, { recursive: true, force: true })
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
