#!/usr/bin/env node
/**
 * pluginRuntime session-context selfcheck — run:
 *   node apps/desktop/src/main/pluginRuntime.sessionContext.selfcheck.mjs
 *
 * Mirrors the REAL pluginRuntime.ts interpolation + capability gating (the
 * module can't be imported in plain node: it has extensionless local .ts
 * imports that Node's type-stripper won't resolve). The regex, replacement
 * rules, and capability check below are copied verbatim from
 * pluginRuntime.ts so this stays a faithful contract test. The real TS is
 * separately compiled by `electron-vite build` in the same verify step.
 *
 * Pack A declares capabilities.sessionContext:true → {{session.id}} /
 * {{session.runId}} resolve; {{session.foo}} stays literal.
 * Pack B declares no such capability → {{session.id}} stays literal.
 * Unknown config/input interpolation is unchanged from prior behavior.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let failed = 0
const check = (cond, label) => {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

// ── verbatim copy of pluginRuntime.ts interpolation ──
const SAFE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/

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

function hasSessionContext(pluginDir) {
  const p = join(pluginDir, 'plugin.json')
  if (!existsSync(p)) return false
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    return raw?.capabilities?.sessionContext === true
  } catch {
    return false
  }
}

function pluginsRoot(dataRoot) {
  return join(dataRoot, 'agent', 'plugins')
}

// disk-backed replica of invokePluginTool (text kind only — what the test needs)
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
  let config = {}
  const cfgPath = join(pluginDir, 'config.json')
  if (existsSync(cfgPath)) config = JSON.parse(readFileSync(cfgPath, 'utf8'))
  const sessionCtx = session && hasSessionContext(pluginDir) ? { id: session.id, runId: session.runId ?? '' } : undefined
  if (spec.kind === 'text') {
    const tpl = typeof spec.text === 'string' ? spec.text : typeof spec.template === 'string' ? spec.template : null
    if (tpl === null) return { ok: false, message: 'no template' }
    return { ok: true, value: { text: interpolate(tpl, argObj, config, sessionCtx) } }
  }
  return { ok: false, message: 'http not covered by selfcheck' }
}

// ── temp dataRoot with pack A (flag on) + pack B (flag off) ──
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-sctx-'))
const root = pluginsRoot(dataRoot)
const packA = join(root, 'pack-a')
const packB = join(root, 'pack-b')
mkdirSync(packA, { recursive: true })
mkdirSync(packB, { recursive: true })

writeFileSync(join(packA, 'plugin.json'), JSON.stringify({
  id: 'pack-a', name: 'Pack A', version: '0.0.1', api: 2, bricks: ['tools'],
  capabilities: { sessionContext: true },
}))
writeFileSync(join(packA, 'config.json'), JSON.stringify({ apikey: 'secret-KEY' }))
writeFileSync(join(packA, 'tools.json'), JSON.stringify({
  tools: [{
    name: 'greet', description: 'g', kind: 'text',
    text: 'id={{session.id}} rid={{session.runId}} foo={{session.foo}} key={{config.apikey}} arg={{input.arg1}} miss={{nope}}',
  }],
}))

writeFileSync(join(packB, 'plugin.json'), JSON.stringify({
  id: 'pack-b', name: 'Pack B', version: '0.0.1', api: 2, bricks: ['tools'],
}))
writeFileSync(join(packB, 'tools.json'), JSON.stringify({
  tools: [{ name: 'echo', description: 'e', kind: 'text', text: 'id={{session.id}}' }],
}))

// capability flags
check(hasSessionContext(packA) === true, 'pack A hasSessionContext true')
check(hasSessionContext(packB) === false, 'pack B hasSessionContext false')

// ── core interpolate checks ──
const args = { arg1: 'VAL' }
const cfg = { apikey: 'secret-KEY' }

// pack A, session present, runId absent → runId resolves to empty string
const ctxA = interpolate(
  'id={{session.id}} rid={{session.runId}} foo={{session.foo}} key={{config.apikey}} arg={{input.arg1}} miss={{nope}}',
  args, cfg, { id: 'S1', runId: '' },
)
check(ctxA.includes('id=S1'), 'A: {{session.id}} → S1')
check(ctxA.includes('rid= foo='), 'A: {{session.runId}} → empty string (no trailing val)')
check(ctxA.includes('foo={{session.foo}}'), 'A: {{session.foo}} stays literal')
check(ctxA.includes('key=secret-KEY'), 'A: {{config.apikey}} unchanged')
check(ctxA.includes('arg=VAL'), 'A: {{input.arg1}} unchanged')
check(ctxA.includes('miss='), 'A: {{nope}} → empty (existing arg behavior)')

// pack A, runId present
const ctxAR = interpolate('rid={{session.runId}}', args, cfg, { id: 'S1', runId: 'R9' })
check(ctxAR.includes('rid=R9'), 'A: {{session.runId}} → R9 when present')

// pack B (no sessionCtx) → session tokens stay literal
check(interpolate('id={{session.id}}', args, cfg, undefined).includes('{{session.id}}'), 'no ctx: {{session.id}} literal')
// NOTE: bare interpolate resolves whenever a sessionCtx is passed; the
// capability gate lives in invokePluginTool (verified at the invoke level below).

// ── end-to-end disk invoke ──
const rA = await invokePluginTool(dataRoot, 'plugin.pack-a.greet', { arg1: 'VAL' }, { id: 'S1' })
check(rA.ok && rA.value.text.includes('id=S1'), 'invoke A: {{session.id}} resolved via disk')
check(rA.ok && rA.value.text.includes('rid=') && !rA.value.text.includes('rid=S1'), 'invoke A: runId empty')
check(rA.ok && rA.value.text.includes('foo={{session.foo}}'), 'invoke A: {{session.foo}} literal')
check(rA.ok && rA.value.text.includes('key=secret-KEY') && rA.value.text.includes('arg=VAL'), 'invoke A: config/input untouched (lowercase slug key)')

const rB = await invokePluginTool(dataRoot, 'plugin.pack-b.echo', {}, { id: 'S1' })
check(rB.ok && rB.value.text.includes('{{session.id}}'), 'invoke B: {{session.id}} literal (capability off)')

rmSync(dataRoot, { recursive: true, force: true })
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
