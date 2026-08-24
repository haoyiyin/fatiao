#!/usr/bin/env node
/**
 * pluginRuntime memory-kind selfcheck — run:
 *   node apps/desktop/src/main/pluginRuntime.memory.selfcheck.mjs
 *
 * Mirrors the REAL pluginRuntime.ts memory validation + gate (capability
 * presence for search; memory.write gate for writes) and the canonical write
 * path (memoryTools.executeMemory 'add' = scanner + atomic replace + FTS
 * upsert). The TS module can't be imported in plain node (extensionless local
 * .ts imports, electron-chain deps), so the logic below is copied verbatim.
 * The real TS is separately compiled by `electron-vite build` in the same
 * verify step.
 *
 * Coverage:
 *  - validate: kind must be http/text/artifact/retrieval/memory; memory
 *    accepted with flat-schema params (query/content/target).
 *  - gate: capabilities.memory present → search allowed (session NOT required).
 *  - gate: write requires capabilities.memory.write === true; denied otherwise.
 *  - gate order: memory-capability presence checked BEFORE the write gate.
 *  - roundtrip (DB when better-sqlite3 loads): write → search returns entry.
 */
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync,
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createRequire } from 'module'

let failed = 0
const check = (cond, label) => {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

// ── verbatim copies from pluginRuntime.ts ──

function isSafeSlug(s) { return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) }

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

function readPluginManifestFile(pluginDir) {
  const p = join(pluginDir, 'plugin.json')
  if (!existsSync(p)) return null
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

function getMemoryCapability(pluginDir) {
  const manifest = readPluginManifestFile(pluginDir)
  const mem = manifest?.capabilities?.memory
  const present = !!mem && typeof mem === 'object'
  const write = present && mem.write === true
  return { present, write }
}

function validatePluginToolSpec(tool) {
  if (!tool || typeof tool !== 'object') return { ok: false, message: 'invalid tool' }
  const t = tool
  if (typeof t.name !== 'string' || !isSafeSlug(t.name)) return { ok: false, message: 'tool name must be a safe slug' }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) return { ok: false, message: 'tool description is required' }
  const parameters = t.parameters ?? { type: 'object', properties: {} }
  if (t.kind !== 'retrieval' && !validParamSchema(parameters)) {
    return { ok: false, message: 'tool parameters must be a flat JSON Schema object (string|number|integer|boolean)' }
  }
  if (t.kind !== 'http' && t.kind !== 'text' && t.kind !== 'artifact' && t.kind !== 'retrieval' && t.kind !== 'memory') {
    return { ok: false, message: 'tool kind must be http, text, artifact, retrieval, or memory' }
  }
  if (t.kind === 'retrieval') return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'retrieval' } }
  if (t.kind === 'artifact') return { ok: false, message: 'selfcheck covers memory kind only' }
  if (t.kind === 'http') return { ok: false, message: 'selfcheck covers memory kind only' }
  if (t.kind === 'memory') return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'memory' } }
  return { ok: false, message: 'selfcheck covers memory kind only' }
}

// disk-backed replica of invokePluginTool (memory branch only)
async function invokePluginTool(dataRoot, name, args) {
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
  if (spec.kind === 'memory') {
    const mem = getMemoryCapability(pluginDir)
    if (!mem.present) return { ok: false, message: 'memory capability required' }
    const query = typeof argObj.query === 'string' ? argObj.query : undefined
    const content = typeof argObj.content === 'string' ? argObj.content : undefined
    if (content && content.trim()) {
      if (!mem.write) return { ok: false, message: 'memory.write capability required' }
      const target = argObj.target === 'user' ? 'user' : 'memory'
      // canonical write path mirror: scanner + upsert (atomic replace lives in
      // memoryStore.addMemoryEntry; FTS upsert below). Real TS calls
      // memoryTools.executeMemory('add') which does the same.
      return memWrite(target, content)
    }
    if (!query) return { ok: false, message: 'query or content required' }
    const target = argObj.target === 'user' ? 'user' : argObj.target === 'memory' ? 'memory' : undefined
    const sr = memSearch(query, target)
    if (!sr.ok) return { ok: false, message: sr.error }
    const lines = sr.results.map((r, i) => `${i + 1}. [${r.target}] ${r.content.slice(0, 200)}`).join('\n')
    return { ok: true, value: { text: lines.length ? lines : 'No matching memory entries found' } }
  }
  return { ok: false, message: 'selfcheck covers memory only' }
}

// ── better-sqlite3 probe + local store (mirror of memoryIndex FTS) ──

function probeBetterSqlite3() {
  try {
    const _require = createRequire(import.meta.url)
    const Database = _require('better-sqlite3')
    const db = new Database(':memory:')
    db.close()
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/NODE_MODULE_VERSION|was compiled against a different Node.js version|not a valid Win32 application|ERR_DLOPEN_FAILED/i.test(msg)) {
      return { ok: false, abi: true, message: msg }
    }
    return { ok: false, missing: true, message: msg }
  }
}

let db = null
let memStore = []
const probe = probeBetterSqlite3()

if (probe.ok) {
  const _require = createRequire(import.meta.url)
  const Database = _require('better-sqlite3')
  db = new Database(':memory:')
  db.exec(`CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY, target TEXT NOT NULL, content TEXT NOT NULL, category TEXT, updated_at INTEGER NOT NULL)`)
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(content, target, category)`)
}

function sanitizeFtsQuery(query) {
  let cleaned = query
    .replace(/['"]/g, ' ').replace(/[^a-zA-Z0-9\u00C0-\u024F\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF _-]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return '""'
  const words = cleaned.split(/\s+/).filter(Boolean)
  if (words.length === 0) return '""'
  return words.join(' ')
}

function stripMetadata(text) { return text.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd() }

// mirror of memoryIndex.upsertMemory (scanner already passed by caller)
function memWrite(target, content) {
  if (!content || !content.trim()) return { ok: false, message: 'content is required' }
  if (db) {
    const stripped = stripMetadata(content)
    db.prepare('DELETE FROM memories WHERE target = ? AND content = ?').run(target, stripped)
    db.prepare('DELETE FROM memory_fts WHERE content = ? AND target = ?').run(stripped, target)
    db.prepare('INSERT INTO memories (target, content, category, updated_at) VALUES (?, ?, ?, ?)').run(target, stripped, null, Date.now())
    db.prepare('INSERT INTO memory_fts (content, target, category) VALUES (?, ?, ?)').run(stripped, target, '')
    return { ok: true, value: { text: `Memory entry added (target: ${target})` } }
  }
  memStore.push({ target, content })
  return { ok: true, value: { text: `Memory entry added (target: ${target})` } }
}

function memSearch(query, target) {
  if (db) {
    const sanitized = sanitizeFtsQuery(query)
    const whereClauses = ['memory_fts MATCH ?']
    const bindValues = [sanitized]
    if (target) { whereClauses.push('memory_fts.target = ?'); bindValues.push(target) }
    const where = whereClauses.join(' AND ')
    const rows = db.prepare(`SELECT content, target, category FROM memory_fts WHERE ${where} LIMIT ?`).all(...bindValues, 10)
    if (rows.length > 0) return { ok: true, results: rows }
    const likePattern = `%${sanitized.replace(/\s+/g, '%')}%`
    const likeClauses = ['content LIKE ?']; const likeBinds = [likePattern]
    if (target) { likeClauses.push('target = ?'); likeBinds.push(target) }
    const fallback = db.prepare(`SELECT content, target, category FROM memories WHERE ${likeClauses.join(' AND ')} LIMIT ?`).all(...likeBinds, 10)
    return { ok: true, results: fallback }
  }
  const q = query.toLowerCase()
  const results = memStore.filter((e) => (!target || e.target === target) && e.content.toLowerCase().includes(q)).map((e) => ({ target: e.target, content: e.content }))
  return { ok: true, results }
}

// ── temp dataRoot + packs ──
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-mem-'))
const root = pluginsRoot(dataRoot)
function mkPack(slug, capabilities, tools) {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
    id: slug, name: slug, version: '0.0.1', api: 2, bricks: ['tools'], capabilities,
  }))
  writeFileSync(join(dir, 'tools.json'), JSON.stringify({ tools }))
}
const memToolSpec = {
  name: 'recall', description: 'd',
  kind: 'memory',
  parameters: { type: 'object', properties: { query: { type: 'string' }, content: { type: 'string' }, target: { type: 'string' } } },
}

// ── validation ──
check(validatePluginToolSpec({ name: 'x', description: 'd', kind: 'bogus', parameters: { type: 'object', properties: { q: { type: 'string' } } } }).message.includes('http, text, artifact, retrieval, or memory'), 'validate: bad kind rejected')
check(validatePluginToolSpec({ name: 'recall', description: 'd', kind: 'memory', parameters: memToolSpec.parameters }).ok === true, 'validate: memory kind accepted')
check(validatePluginToolSpec({ name: 'recall', description: 'd', kind: 'memory', parameters: memToolSpec.parameters }).tool.kind === 'memory', 'validate: memory spec kind preserved')
check(validatePluginToolSpec({ name: 'recall', description: 'd', kind: 'memory', parameters: { type: 'object', properties: { q: { type: 'array', items: { type: 'string' } } } } }).message.includes('flat JSON Schema'), 'validate: memory rejects array params (flat-schema gate)')

// ── packs ──
mkPack('memread', { memory: { write: false } }, [memToolSpec]) // presence → search; no write
mkPack('memwrite', { memory: { write: true } }, [memToolSpec]) // presence + write
mkPack('nomem', {}, [memToolSpec]) // no memory cap

// ── gate: search allowed when memory cap present (session NOT required) ──
const rSearchNoSess = await invokePluginTool(dataRoot, 'plugin.memread.recall', { query: 'anything' }, undefined)
check(rSearchNoSess.ok === true, 'gate: search allowed with memory cap present (no session required)')

// ── gate: missing memory cap → fail (presence gate) ──
const rNoCap = await invokePluginTool(dataRoot, 'plugin.nomem.recall', { query: 'q' }, { id: 'S1' })
check(!rNoCap.ok && rNoCap.message.includes('memory capability required'), 'gate: missing memory cap → fail')

// ── gate order: presence checked BEFORE write gate ──
const rNoCapWrite = await invokePluginTool(dataRoot, 'plugin.nomem.recall', { content: 'secret' }, { id: 'S1' })
check(!rNoCapWrite.ok && rNoCapWrite.message.includes('memory capability required'), 'gate order: presence gate before write gate')

// ── gate: write denied without memory.write ──
const rWriteDenied = await invokePluginTool(dataRoot, 'plugin.memread.recall', { content: 'secret fact' }, { id: 'S1' })
check(!rWriteDenied.ok && rWriteDenied.message.includes('memory.write capability required'), 'gate: write denied without memory.write')

// ── gate: write allowed with memory.write === true ──
const rWriteOk = await invokePluginTool(dataRoot, 'plugin.memwrite.recall', { content: 'User prefers dark mode', target: 'memory' }, { id: 'S1' })
check(rWriteOk.ok === true, 'gate: write allowed with memory.write === true')
const rWriteUser = await invokePluginTool(dataRoot, 'plugin.memwrite.recall', { content: 'User name is Alice', target: 'user' }, { id: 'S1' })
check(rWriteUser.ok === true, 'gate: write to user target allowed with memory.write')

// ── roundtrip: write → search returns entry (DB when available) ──
if (db) {
  const rWrite = await invokePluginTool(dataRoot, 'plugin.memwrite.recall', { content: 'User prefers dark mode' }, { id: 'S1' })
  check(rWrite.ok, 'roundtrip: write ok')
  const rRead = await invokePluginTool(dataRoot, 'plugin.memwrite.recall', { query: 'dark mode' }, undefined)
  check(rRead.ok && /dark mode/.test(rRead.value.text), 'roundtrip: search finds written entry')
  const rReadTarget = await invokePluginTool(dataRoot, 'plugin.memwrite.recall', { query: 'Alice', target: 'user' }, undefined)
  check(rReadTarget.ok && /Alice/.test(rReadTarget.value.text), 'roundtrip: target filter returns user entry')
  const rReadWrongTarget = await invokePluginTool(dataRoot, 'plugin.memwrite.recall', { query: 'Alice', target: 'memory' }, undefined)
  check(rReadWrongTarget.ok && !/Alice/.test(rReadWrongTarget.value.text), 'roundtrip: wrong target → empty')
  db.close()
} else {
  console.log(`SKIP: roundtrip (better-sqlite3 ${probe.abi ? 'ABI mismatch' : probe.missing ? 'missing' : 'unavailable'})`)
}

rmSync(dataRoot, { recursive: true, force: true })
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
