#!/usr/bin/env node
/**
 * pluginRuntime artifact-kind selfcheck — run:
 *   node apps/desktop/src/main/pluginRuntime.artifact.selfcheck.mjs
 *
 * Mirrors the REAL pluginRuntime.ts artifact validation + jail + capability
 * gate + write/card-emit (the module can't be imported in plain node: it has
 * extensionless local .ts imports that Node's type-stripper won't resolve).
 * The regexes, jail rules, and capability checks below are copied verbatim
 * from pluginRuntime.ts so this stays a faithful contract test. The real TS is
 * separately compiled by `electron-vite build` in the same verify step.
 *
 * Coverage:
 *  - validate: kind must be http/text/artifact; artifact fileName required,
 *    no absolute path, no `..` segments; content required non-empty.
 *  - gate: capabilities.artifacts required; capabilities.sessionFiles required
 *    when fileName/content contains {{session.*}}; session required (fail-closed).
 *  - write + card emit: jailed file written to session cwd; importSessionCwdFile
 *    spy invoked with {absPath, sessionCwd, sessionId}; returns 已写入 <relpath>.
 *  - interpolate: {{config.*}}/{{input.*}}/{{session.*}} resolve in fileName/content.
 */
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync,
} from 'fs'
import { join, resolve, isAbsolute, relative, sep, basename } from 'path'
import { tmpdir } from 'os'

let failed = 0
const check = (cond, label) => {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

// ── verbatim copies from pluginRuntime.ts ──

function isSafeSlug(s) { return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) }

function interpolate(template, args, config, sessionCtx) {
  return template.replace(
    /\{\{(?:config\.([a-z0-9]+(?:-[a-z0-9]+)*)|input\.([a-z0-9]+(?:-[a-z0-9]+)*)|session\.(id|runId)|([a-z0-9-]+))\}\}/g,
    (_m, cfgKey, inputKey, sessionKey, argKey) => {
      if (cfgKey) return String(config[cfgKey] ?? '')
      if (sessionKey) return sessionCtx ? String((sessionCtx)[sessionKey] ?? '') : _m
      const key = inputKey ?? argKey
      return String(args[key] ?? '')
    },
  )
}

function hasCapability(pluginDir, cap) {
  const p = join(pluginDir, 'plugin.json')
  if (!existsSync(p)) return false
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    return raw?.capabilities?.[cap] === true
  } catch { return false }
}

function pluginsRoot(dataRoot) { return join(dataRoot, 'agent', 'plugins') }

// disk-backed replica of validatePluginToolSpec (artifact branch + guards)
function validatePluginToolSpec(tool) {
  if (!tool || typeof tool !== 'object') return { ok: false, message: 'invalid tool' }
  const t = tool
  if (typeof t.name !== 'string' || !isSafeSlug(t.name)) return { ok: false, message: 'tool name must be a safe slug' }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) return { ok: false, message: 'tool description is required' }
  const parameters = t.parameters ?? { type: 'object', properties: {} }
  if (t.kind !== 'http' && t.kind !== 'text' && t.kind !== 'artifact') return { ok: false, message: 'tool kind must be http, text, or artifact' }
  if (t.kind === 'artifact') {
    if (typeof t.fileName !== 'string' || !t.fileName) return { ok: false, message: 'artifact fileName is required' }
    if (isAbsolute(t.fileName) || t.fileName.split(/[\\/]/).some((part) => part === '..')) return { ok: false, message: 'artifact fileName must stay within session cwd' }
    if (typeof t.content !== 'string' || t.content.length === 0) return { ok: false, message: 'artifact content is required' }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'artifact', fileName: t.fileName, content: t.content } }
  }
  return { ok: false, message: 'selfcheck covers artifact kind only' }
}

// disk-backed replica of invokePluginTool (artifact branch)
async function invokePluginTool(dataRoot, name, args, session, cardSpy) {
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
  let config = {}
  const cfgPath = join(pluginDir, 'config.json')
  if (existsSync(cfgPath)) config = JSON.parse(readFileSync(cfgPath, 'utf8'))
  const hasCap = (c) => hasCapability(pluginDir, c)

  if (spec.kind === 'artifact') {
    if (!hasCap('artifacts')) return { ok: false, message: 'artifact capability required' }
    if (!session) return { ok: false, message: 'session required' }
    const usesSession = /\{\{session\.(?:id|runId)\}\}/.test(spec.fileName) || /\{\{session\.(?:id|runId)\}\}/.test(spec.content)
    if (usesSession && !hasCap('sessionFiles')) return { ok: false, message: 'sessionFiles capability required' }
    const artifactSessionCtx = hasCap('sessionFiles') ? { id: session.id, runId: session.runId ?? '' } : undefined
    const cwd = sessionCwdFor()
    const relPath = interpolate(spec.fileName, argObj, config, artifactSessionCtx)
    if (isAbsolute(relPath) || relPath.split(/[\\/]/).some((part) => part === '..')) return { ok: false, message: 'artifact fileName must stay within session cwd' }
    const absPath = resolve(cwd, relPath)
    if (absPath !== cwd && !absPath.startsWith(cwd + sep)) return { ok: false, message: 'artifact fileName escapes session cwd' }
    const content = interpolate(spec.content, argObj, config, artifactSessionCtx)
    if (!content) return { ok: false, message: 'artifact content is empty' }
    mkdirSync(join(absPath, '..'), { recursive: true })
    writeFileSync(absPath, content, 'utf8')
    let meta = null
    try { meta = await cardSpy({ absPath, sessionCwd: cwd, sessionId: session.id }) } catch (e) { return { ok: false, message: String(e) } }
    return { ok: true, value: { text: `已写入 ${relative(cwd, absPath).replace(/\\/g, '/')}` } }
  }
  return { ok: false, message: 'selfcheck covers artifact only' }
}

// ── temp dataRoot + session cwd ──
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-art-'))
const sessionCwd = join(dataRoot, 'session-cwd')
mkdirSync(sessionCwd, { recursive: true })
function sessionCwdFor() { return sessionCwd }

const cardCalls = []
async function cardSpy(opts) {
  if (!existsSync(opts.absPath)) throw new Error('card spy: file missing at ' + opts.absPath)
  cardCalls.push(opts)
  return { id: 'art-1', format: 'document', title: basename(opts.absPath).replace(/\.[^.]+$/, '') }
}

const root = pluginsRoot(dataRoot)
function mkPack(slug, capabilities, tools, config) {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
    id: slug, name: slug, version: '0.0.1', api: 2, bricks: ['tools'], capabilities,
  }))
  writeFileSync(join(dir, 'tools.json'), JSON.stringify({ tools }))
  if (config) writeFileSync(join(dir, 'config.json'), JSON.stringify(config))
}

// ── validation cases ──
check(validatePluginToolSpec({ name: 'x', description: 'd', kind: 'bogus', fileName: 'a.md', content: 'c' }).message.includes('http, text, or artifact'), 'validate: bad kind rejected')
check(validatePluginToolSpec({ name: 'x', description: 'd', kind: 'artifact', fileName: '../evil.md', content: 'c' }).message.includes('must stay within session cwd'), 'validate: .. fileName rejected')
check(validatePluginToolSpec({ name: 'x', description: 'd', kind: 'artifact', fileName: '/abs.md', content: 'c' }).message.includes('must stay within session cwd'), 'validate: absolute fileName rejected')
check(validatePluginToolSpec({ name: 'x', description: 'd', kind: 'artifact', content: 'c' }).message.includes('required'), 'validate: missing fileName rejected')
check(validatePluginToolSpec({ name: 'x', description: 'd', kind: 'artifact', fileName: 'out.md' }).message.includes('required'), 'validate: missing content rejected')
check(validatePluginToolSpec({ name: 'x', description: 'd', kind: 'artifact', fileName: 'out.md', content: 'hi' }).ok === true, 'validate: valid artifact spec accepted')

// ── packs ──
mkPack('artok', { artifacts: true }, [
  { name: 'note', description: 'd', kind: 'artifact', fileName: 'out.md', content: '# hi {{input.name}}' },
  { name: 'named', description: 'd', kind: 'artifact', fileName: 'notes/{{config.title}}.md', content: 'body' },
])
writeFileSync(join(root, 'artok', 'config.json'), JSON.stringify({ title: 'X' }))

mkPack('noart', {}, [
  { name: 'note', description: 'd', kind: 'artifact', fileName: 'out.md', content: 'c' },
])

mkPack('artnosess', { artifacts: true }, [
  { name: 'note', description: 'd', kind: 'artifact', fileName: 'out.md', content: 'id={{session.id}}' },
])

mkPack('artfull', { artifacts: true, sessionFiles: true }, [
  { name: 'note', description: 'd', kind: 'artifact', fileName: 'ses.md', content: 'id={{session.id}}' },
])

// ── capability gate ──
const rNoArt = await invokePluginTool(dataRoot, 'plugin.noart.note', {}, { id: 'S1' }, cardSpy)
check(!rNoArt.ok && rNoArt.message.includes('artifact capability required'), 'gate: missing artifacts cap → fail')

const rNoSession = await invokePluginTool(dataRoot, 'plugin.artok.note', { name: 'Bob' }, undefined, cardSpy)
check(!rNoSession.ok && rNoSession.message.includes('session required'), 'gate: missing session → fail (fail-closed)')

const rNoSessFile = await invokePluginTool(dataRoot, 'plugin.artnosess.note', {}, { id: 'S1' }, cardSpy)
check(!rNoSessFile.ok && rNoSessFile.message.includes('sessionFiles capability required'), 'gate: session token without sessionFiles → fail')

// ── runtime jail (interpolated fileName escapes) ──
mkPack('artesc', { artifacts: true }, [
  { name: 'note', description: 'd', kind: 'artifact', fileName: '{{input.f}}', content: 'c' },
])
const rEsc = await invokePluginTool(dataRoot, 'plugin.artesc.note', { f: '../evil.md' }, { id: 'S1' }, cardSpy)
check(!rEsc.ok && rEsc.message.includes('must stay within session cwd'), 'jail: interpolated ../ fileName rejected at execute')

// ── write + card emit + interpolate ──
const rWrite = await invokePluginTool(dataRoot, 'plugin.artok.note', { name: 'Bob' }, { id: 'S1' }, cardSpy)
const writePath = join(sessionCwd, 'out.md')
check(rWrite.ok === true, 'write: artifact invoke ok')
check(rWrite.ok && rWrite.value.text === '已写入 out.md', 'write: returns 已写入 <relpath>')
check(existsSync(writePath) && readFileSync(writePath, 'utf8') === '# hi Bob', 'write: file content interpolated ({{input.name}})')
check(cardCalls.some((c) => c.absPath === writePath && c.sessionCwd === sessionCwd && c.sessionId === 'S1'), 'write: card import spy called with absPath/sessionCwd/sessionId')

// fileName interpolation via {{config.title}}
const rNamed = await invokePluginTool(dataRoot, 'plugin.artok.named', {}, { id: 'S1' }, cardSpy)
const namedPath = join(sessionCwd, 'notes', 'X.md')
check(rNamed.ok && existsSync(namedPath) && readFileSync(namedPath, 'utf8') === 'body', 'write: fileName {{config.title}} interpolated → notes/X.md')

// session interpolation (sessionFiles on)
const rSess = await invokePluginTool(dataRoot, 'plugin.artfull.note', {}, { id: 'S7' }, cardSpy)
const sessPath = join(sessionCwd, 'ses.md')
check(rSess.ok && existsSync(sessPath) && readFileSync(sessPath, 'utf8') === 'id=S7', 'write: {{session.id}} interpolated when sessionFiles cap on')

rmSync(dataRoot, { recursive: true, force: true })
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
