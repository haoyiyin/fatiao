#!/usr/bin/env node
/**
 * pluginRuntime retrieval-kind selfcheck — run:
 *   node apps/desktop/src/main/pluginRuntime.retrieval.selfcheck.mjs
 *
 * Mirrors the REAL pluginRuntime.ts validation + capability/session gate and the
 * knowledgeTools.ts runPluginRetrieval bridge (sidecar search path + kbScope
 * jail). The TS module can't be imported in plain node (extensionless local
 * .ts imports), so the logic below is copied verbatim so this stays a faithful
 * contract test. The real TS is separately compiled by `electron-vite build`
 * in the same verify step.
 *
 * Coverage:
 *  - validate: kind must be http/text/artifact/retrieval; retrieval accepted
 *    with no params OR with array kbIds param (bypasses the flat-schema gate,
 *    which rejects array properties).
 *  - gate (invokePluginTool retrieval branch): capabilities.retrieval required;
 *    session required (fail-closed).
 *  - bridge (runPluginRetrieval): capability+session+attached KBs → sidecar
 *    items returned; kbScope jail rejects unattached / un-mounted KBs.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'fs'
import { join, dirname } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'

let failed = 0
const check = (cond, label) => {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

// ── verbatim copies from pluginRuntime.ts ──

function isSafeSlug(s) { return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) }

// flat-schema gate mirror (used by non-retrieval kinds; not exercised heavily)
function validParamSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false
  const s = schema
  if (s.type !== 'object') return false
  if (typeof s.properties !== 'object' || s.properties === null || Array.isArray(s.properties)) {
    return typeof s.properties === 'undefined'
  }
  for (const [key, raw] of Object.entries(s.properties)) {
    if (!isSafeSlug(key)) return false
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const p = raw
    if (!['string', 'number', 'integer', 'boolean'].includes(String(p.type))) return false
    if (p.type === 'object' || p.type === 'array') return false
  }
  return true
}

function pluginsRoot(dataRoot) { return join(dataRoot, 'agent', 'plugins') }

// disk-backed replica of validatePluginToolSpec (retrieval branch + guards)
function validatePluginToolSpec(tool) {
  if (!tool || typeof tool !== 'object') return { ok: false, message: 'invalid tool' }
  const t = tool
  if (typeof t.name !== 'string' || !isSafeSlug(t.name)) return { ok: false, message: 'tool name must be a safe slug' }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) return { ok: false, message: 'tool description is required' }
  const parameters = t.parameters ?? { type: 'object', properties: {} }
  // retrieval params carry an array (kbIds) so they bypass the flat-schema gate
  if (t.kind !== 'retrieval' && !validParamSchema(parameters)) {
    return { ok: false, message: 'tool parameters must be a flat JSON Schema object (string|number|integer|boolean)' }
  }
  if (t.kind !== 'http' && t.kind !== 'text' && t.kind !== 'artifact' && t.kind !== 'retrieval') {
    return { ok: false, message: 'tool kind must be http, text, artifact, or retrieval' }
  }
  if (t.kind === 'retrieval') {
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'retrieval' } }
  }
  return { ok: false, message: 'selfcheck covers retrieval kind only' }
}

function hasCapability(pluginDir, cap) {
  const p = join(pluginDir, 'plugin.json')
  if (!existsSync(p)) return false
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    return raw?.capabilities?.[cap] === true
  } catch { return false }
}

// ── verbatim copies from knowledgeTools.ts runPluginRetrieval / searchKnowledge ──

const kbScope = new Map()
let sidecar = null

function setKnowledgeScope(sessionId, ids) { kbScope.set(sessionId, [...ids]) }
function setSidecar(s) { sidecar = s }
function knowledgeWanted() { return true }

function searchSchemaParse(args) {
  if (!args || typeof args !== 'object') return { ok: false }
  const a = args
  if (!Array.isArray(a.kbIds) || a.kbIds.length === 0 || !a.kbIds.every((x) => typeof x === 'string' && x.length > 0)) return { ok: false }
  if (typeof a.query !== 'string' || a.query.length === 0) return { ok: false }
  return { ok: true, data: a }
}

async function runPluginRetrieval(sessionId, args) {
  const parsed = searchSchemaParse(args)
  if (!parsed.ok) return { ok: false, message: 'retrieval 参数无效（需要 query 与 kbIds）' }
  if (!knowledgeWanted()) return { ok: false, message: '该能力所属出厂插件已关闭。', fatiaoCode: 'E_PLUGIN_DISABLED' }
  const attached = sessionId ? (kbScope.get(sessionId) ?? []) : []
  if (attached.length === 0) return { ok: false, message: '当前会话未挂载知识库', fatiaoCode: 'KB_NOT_FOUND' }
  for (const id of parsed.data.kbIds) {
    if (!attached.includes(id)) return { ok: false, message: '该知识库未挂载到当前会话', fatiaoCode: 'KB_NOT_FOUND' }
  }
  if (!sidecar) return { ok: false, message: '知识库服务未初始化', fatiaoCode: 'KB_SIDECAR_UNREACHABLE' }
  const ensure = await sidecar.ensureReady()
  if (!ensure.ok) return { ok: false, message: ensure.message ?? '知识库服务不可用', fatiaoCode: ensure.fatiaoCode }
  const res = await sidecar.sidecarFetch('/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kb_ids: parsed.data.kbIds, query: parsed.data.query, limit: parsed.data.limit ?? 5 }),
  })
  const body = (res.data ?? {})
  if (!res.ok || body.ok === false) {
    return { ok: false, message: body.error ?? res.message ?? '知识库检索失败', fatiaoCode: body.code ?? res.fatiaoCode }
  }
  const items = (body.chunks ?? []).map((c) => ({ source: c.source, tag: c.tag, chunk: c.chunk, score: c.score }))
  return { ok: true, value: { items } }
}

// disk-backed replica of invokePluginTool (retrieval branch)
async function invokePluginTool(dataRoot, name, args, session) {
  const m = /^plugin\.([a-z0-9]+(?:-[a-z0-9]+)*)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(name)
  if (!m) return { ok: false, message: `Invalid plugin tool name: ${name}` }
  const slug = m[1]
  const tool = m[2]
  const pluginDir = join(pluginsRoot(dataRoot), slug)
  const toolsPath = join(pluginDir, 'tools.json')
  if (!existsSync(toolsPath)) return { ok: false, message: 'no tools' }
  const raw = JSON.parse(readFileSync(toolsPath, 'utf8'))
  const arr = Array.isArray(raw) ? raw : raw.tools
  const spec = (arr ?? []).find((t) => t.name === tool)
  if (!spec) return { ok: false, message: `Plugin tool not found: ${name}` }
  const argObj = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  if (spec.kind === 'retrieval') {
    if (!hasCapability(pluginDir, 'retrieval')) return { ok: false, message: 'retrieval capability required' }
    if (!session) return { ok: false, message: 'session required' }
    const obs = await runPluginRetrieval(session.id, argObj)
    return obs.ok ? { ok: true, value: obs.value } : { ok: false, message: obs.message, fatiaoCode: obs.fatiaoCode }
  }
  return { ok: false, message: 'selfcheck covers retrieval only' }
}

// ── temp dataRoot + packs ──
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-ret-'))
const root = pluginsRoot(dataRoot)
function mkPack(slug, capabilities, tools) {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
    id: slug, name: slug, version: '0.0.1', api: 2, bricks: ['tools'], capabilities,
  }))
  writeFileSync(join(dir, 'tools.json'), JSON.stringify({ tools }))
}

// ── validation cases ──
check(validatePluginToolSpec({ name: 'x', description: 'd', kind: 'bogus' }).message.includes('http, text, artifact, or retrieval'), 'validate: bad kind rejected')
check(validatePluginToolSpec({ name: 'ret', description: 'd', kind: 'retrieval' }).ok === true, 'validate: retrieval kind accepted (no params)')
const retSpec = validatePluginToolSpec({
  name: 'ret', description: 'd', kind: 'retrieval',
  parameters: { type: 'object', properties: { query: { type: 'string' }, kbIds: { type: 'array', items: { type: 'string' } } } },
})
check(retSpec.ok === true, 'validate: retrieval accepted with array kbIds param (bypasses flat-schema gate)')
check(retSpec.ok && retSpec.tool.kind === 'retrieval', 'validate: retrieval spec kind preserved')

// ── packs ──
mkPack('retok', { retrieval: true }, [{ name: 'search', description: 'd', kind: 'retrieval' }])
mkPack('noret', {}, [{ name: 'search', description: 'd', kind: 'retrieval' }])

// ── capability gate ──
const rNoCap = await invokePluginTool(dataRoot, 'plugin.noret.search', { query: 'q', kbIds: ['k1'] }, { id: 'S1' })
check(!rNoCap.ok && rNoCap.message.includes('retrieval capability required'), 'gate: missing retrieval cap → fail')

// ── gate order: capability checked before session/bridge ──
// noret has no retrieval cap AND no session is supplied; the cap gate must
// fire first (before the session gate and before the bridge call).
const rNoCapNoSess = await invokePluginTool(dataRoot, 'plugin.noret.search', { query: 'q', kbIds: ['k1'] }, undefined)
check(!rNoCapNoSess.ok && rNoCapNoSess.message.includes('retrieval capability required'), 'gate order: capability checked before session/bridge')

// ── session gate (fail-closed) ──
const rNoSess = await invokePluginTool(dataRoot, 'plugin.retok.search', { query: 'q', kbIds: ['k1'] }, undefined)
check(!rNoSess.ok && rNoSess.message.includes('session required'), 'gate: missing session → fail (fail-closed)')

// ── bridge success + kbScope jail ──
setKnowledgeScope('S1', ['k1', 'k2'])
setSidecar({
  ensureReady: async () => ({ ok: true }),
  sidecarFetch: async () => ({ ok: true, data: { ok: true, chunks: [{ source: 'f.md', tag: 't', chunk: 'c', score: 0.5 }] } }),
})
const rOk = await invokePluginTool(dataRoot, 'plugin.retok.search', { query: 'q', kbIds: ['k1'] }, { id: 'S1' })
check(rOk.ok && Array.isArray(rOk.value.items) && rOk.value.items.length === 1, 'bridge: capability+session+attached → items returned')
check(rOk.ok && rOk.value.items[0].chunk === 'c', 'bridge: sidecar chunk mapped to {source,tag,chunk,score}')

// jail: kbId not attached
const rJail = await invokePluginTool(dataRoot, 'plugin.retok.search', { query: 'q', kbIds: ['kX'] }, { id: 'S1' })
check(!rJail.ok && rJail.message.includes('未挂载') && rJail.fatiaoCode === 'KB_NOT_FOUND', 'jail: unattached kbId → KB_NOT_FOUND')

// jail: no KB attached to session
setKnowledgeScope('S2', [])
const rNoKb = await invokePluginTool(dataRoot, 'plugin.retok.search', { query: 'q', kbIds: ['k1'] }, { id: 'S2' })
check(!rNoKb.ok && rNoKb.message.includes('未挂载知识库'), 'jail: session has no attached KB → fail')

// ── jail: cross-session kbId (per-session kbScope Map) ──
// A's kbIds must NOT be reachable from session B. The jail reads kbScope by
// session.id, so B's attached list (its own scope, no overlap with A) must
// reject A's id — mirrors the REAL knowledgeTools.ts jail verbatim.
setKnowledgeScope('SA', ['k1', 'k2'])
setKnowledgeScope('SB', ['k3'])
const rCross = await invokePluginTool(dataRoot, 'plugin.retok.search', { query: 'q', kbIds: ['k1'] }, { id: 'SB' })
check(!rCross.ok && rCross.fatiaoCode === 'KB_NOT_FOUND', 'jail: cross-session kbId (A scoped, B calls with A id) → KB_NOT_FOUND')

// ── chat-mounted KBs: the host seam (getMountedKnowledgeScope + the merge) ──
// Chat mounts (plugin.knowledge.mount) live in the PACK's per-session scope Map,
// so the renderer payload cannot carry them. The host therefore asks the pack for
// the session's scope before composing a run and merges it into the run's kb list
// — that list feeds the {{kbs}} prompt appendix AND the resident prompt-inputs
// fingerprint, so a chat-attached KB must land here or the model gets told
// nothing is attached while the pack would happily search it.
//
// The TS source is not importable here (header note above), so both functions are
// mirrored VERBATIM from src/main/tools/knowledgeTools.ts
// (getMountedKnowledgeScope + kbSanitizePromptName) and src/main/agentIpc.ts
// (withChatMountedKbs). Keep them in sync when editing either file.
function kbSanitizePromptName(raw) {
  const cleaned = String(raw).replace(/\s+/g, ' ').trim().slice(0, 120)
  return cleaned || 'knowledge base'
}
function normalizeMountedScope(out) {
  if (!Array.isArray(out)) return []
  const seen = new Set()
  const list = []
  for (const raw of out) {
    if (!raw || typeof raw !== 'object') continue
    const id = raw.id
    if (typeof id !== 'string' || !id || seen.has(id)) continue
    const name = raw.name
    seen.add(id)
    list.push({ id, name: kbSanitizePromptName(typeof name === 'string' ? name : id) })
  }
  return list
}
function withChatMountedKbsMirror(base, chatMounted) {
  if (chatMounted.length === 0) return base
  const merged = new Map((base ?? []).map((kb) => [kb.id, kb]))
  for (const kb of chatMounted) if (!merged.has(kb.id)) merged.set(kb.id, kb)
  return [...merged.values()]
}

// service output hygiene: junk rows dropped, ids de-duped, names sanitized
{
  const norm = normalizeMountedScope([
    { id: 'a', name: '  我的\n 笔记  ' },
    { id: 'a', name: 'dup-wins-keeps-first' },
    { id: '', name: 'empty id' },
    { id: 42, name: 'non-string id' },
    null,
    'nope',
  ])
  check(JSON.stringify(norm) === JSON.stringify([{ id: 'a', name: '我的 笔记' }]), 'chat scope: ids-only, de-duped, name sanitized')
  check(normalizeMountedScope(undefined).length === 0, 'chat scope: non-array service output → []')
  check(normalizeMountedScope([{ id: 'x' }])[0].name === 'x', 'chat scope: missing name falls back to the id')
}

// merge: renderer/@ list first, chat mounts appended unless already present
{
  const chat = normalizeMountedScope([{ id: 'a', name: 'chat-a' }, { id: 'b', name: 'chat-b' }])
  check(JSON.stringify(withChatMountedKbsMirror(undefined, []) ) === undefined, 'merge: no chat mounts → base untouched (undefined)')
  check(JSON.stringify(withChatMountedKbsMirror(undefined, chat)) === JSON.stringify(chat), 'merge: chat-only session → both KBs attached')
  const base = [{ id: 'a', name: 'renderer-a' }]
  const merged = withChatMountedKbsMirror(base, chat)
  check(JSON.stringify(merged) === JSON.stringify([{ id: 'a', name: 'renderer-a' }, { id: 'b', name: 'chat-b' }]), 'merge: dedupe keeps the renderer name, order preserved')
  check(JSON.stringify(base) === JSON.stringify([{ id: 'a', name: 'renderer-a' }]), 'merge: base array not mutated in place')
}

rmSync(dataRoot, { recursive: true, force: true })

// ── plugin-facing surface audit: sidecar port/token must never reach the plugin ──
// The sidecar token (randomUUID per boot) + port live ONLY in the main
// process (sidecarManager / kbIpc upload, a Node http.request). A plugin runs
// same-world as host chrome and reaches the host via window.api (preload
// allowlist) + pluginUiLoader. None of those three surfaces may bind a server
// or expose the sidecar credentials.
const srcMain = dirname(fileURLToPath(import.meta.url))
const pluginFacingFiles = [
  join(srcMain, 'pluginRuntime.ts'),
  join(srcMain, '..', 'renderer', 'src', 'slots', 'pluginUiLoader.ts'),
  join(srcMain, '..', 'preload', 'index.ts'),
]
const leakRe = /listen\(|getToken\(|getPort\(|currentToken|currentPort|X-Fatiao-Token|sidecarToken|sidecarPort|\bPORT\b|\btoken\b/i
for (const f of pluginFacingFiles) {
  const present = existsSync(f)
  check(present, `audit: plugin-facing surface exists: ${f}`)
  const src = present ? readFileSync(f, 'utf8') : ''
  check(!leakRe.test(src), `audit: no sidecar port/token leak in ${f}`)
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
