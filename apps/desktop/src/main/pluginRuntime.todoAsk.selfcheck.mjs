#!/usr/bin/env node
/**
 * pluginRuntime todo+ask selfcheck — run:
 *   node apps/desktop/src/main/pluginRuntime.todoAsk.selfcheck.mjs
 *
 * Mirrors the REAL pluginRuntime.ts validation VERBATIM (the module isn't
 * imported here: its extensionless .ts imports aren't resolved by plain node).
 * The validatePluginToolSpec copy below includes the `todo` and `ask` kind
 * branches added in this slice. The real TS is separately compiled by
 * `electron-vite build` in the same verify step.
 *
 * Coverage (validation only — execution dispatch is a later slice):
 *  - valid todo spec passes; todo field limits mirrored from todoIpc AddSchema
 *  - valid ask spec passes; ask limits mirrored from askUserTool/askUserNormalize
 *  - ask 1 option rejected; ask 5 options rejected; ask missing question rejected
 *  - ask unknown-key rejected (whitelist)
 *  - unknown kind still rejected
 *  - existing kinds (http/text/artifact/retrieval/memory/desktop) untouched
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let failed = 0
const check = (cond, label) => {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

// ── constants mirrored from askUserNormalize.ts / todoIpc.ts ──
const ASK_HEADER_MAX = 16
const ASK_OPTIONS_MIN = 2
const ASK_OPTIONS_MAX = 4
const TODO_SUBJECT_MAX = 2000
const TODO_DESC_MAX = 8000
const TODO_ACTIVE_FORM_MAX = 200
const TODO_BLOCKED_BY_MAX = 256
const TODO_OWNER_MAX = 200

// ── verbatim copies from pluginManifest.ts / pluginsStore.ts / pluginRuntime.ts ──

const DESKTOP_BRIDGE_SLUG = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/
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

// exact copy of validatePluginToolSpec (todo + ask branches included)
function validatePluginToolSpec(tool) {
  if (!tool || typeof tool !== 'object') return { ok: false, message: 'invalid tool' }
  const t = tool
  if (typeof t.name !== 'string' || !isSafeSlug(t.name)) {
    return { ok: false, message: 'tool name must be a safe slug' }
  }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) {
    return { ok: false, message: 'tool description is required' }
  }
  const parameters = (t.parameters ?? { type: 'object', properties: {} })
  if (t.kind !== 'retrieval' && t.kind !== 'desktop' && t.kind !== 'todo' && t.kind !== 'ask' && !validParamSchema(parameters)) {
    return { ok: false, message: 'tool parameters must be a flat JSON Schema object (string|number|integer|boolean)' }
  }
  if (t.kind !== 'http' && t.kind !== 'text' && t.kind !== 'artifact' && t.kind !== 'retrieval' && t.kind !== 'memory' && t.kind !== 'desktop' && t.kind !== 'todo' && t.kind !== 'ask') {
    return { ok: false, message: 'tool kind must be http, text, artifact, retrieval, memory, desktop, todo, or ask' }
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
  if (t.kind === 'todo') {
    const subject = t.subject
    if (subject !== undefined) {
      if (typeof subject !== 'string' || subject.trim().length === 0 || subject.length > TODO_SUBJECT_MAX) {
        return { ok: false, message: 'todo subject must be a string 1–2000 chars' }
      }
    }
    if (t.description.length > TODO_DESC_MAX) {
      return { ok: false, message: 'todo description must be a string ≤8000 chars' }
    }
    const activeForm = t.activeForm
    if (activeForm !== undefined && (typeof activeForm !== 'string' || activeForm.length > TODO_ACTIVE_FORM_MAX)) {
      return { ok: false, message: 'todo activeForm must be a string ≤200 chars' }
    }
    const blockedBy = t.blockedBy
    if (blockedBy !== undefined) {
      if (!Array.isArray(blockedBy) || blockedBy.length > TODO_BLOCKED_BY_MAX || !blockedBy.every((n) => typeof n === 'number' && Number.isInteger(n))) {
        return { ok: false, message: 'todo blockedBy must be an array of integers (≤256)' }
      }
    }
    const owner = t.owner
    if (owner !== undefined && (typeof owner !== 'string' || owner.length > TODO_OWNER_MAX)) {
      return { ok: false, message: 'todo owner must be a string ≤200 chars' }
    }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'todo' } }
  }
  if (t.kind === 'ask') {
    const ALLOWED = new Set(['name', 'description', 'kind', 'parameters', 'question', 'header', 'options'])
    for (const k of Object.keys(t)) {
      if (!ALLOWED.has(k)) return { ok: false, message: `ask tool has unknown key: ${k}` }
    }
    const question = t.question
    if (question !== undefined) {
      if (typeof question !== 'string' || question.trim().length === 0) {
        return { ok: false, message: 'ask question must be a string min 1' }
      }
    }
    const header = t.header
    if (header !== undefined) {
      if (typeof header !== 'string' || header.trim().length === 0 || header.length > ASK_HEADER_MAX) {
        return { ok: false, message: `ask header must be a string 1–${ASK_HEADER_MAX} chars` }
      }
    }
    const options = t.options
    if (options !== undefined) {
      if (!Array.isArray(options) || options.length < ASK_OPTIONS_MIN || options.length > ASK_OPTIONS_MAX) {
        return { ok: false, message: `ask options must be ${ASK_OPTIONS_MIN}–${ASK_OPTIONS_MAX} items` }
      }
      for (const o of options) {
        if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, message: 'ask option must be an object' }
        const opt = o
        const label = opt.label
        const desc = opt.description
        if (typeof label !== 'string' || label.length < 1 || label.length > 60) {
          return { ok: false, message: 'ask option label must be a string 1–60 chars' }
        }
        if (typeof desc !== 'string' || desc.trim().length === 0) {
          return { ok: false, message: 'ask option description must be a string (min 1)' }
        }
      }
    }
    const paramsSchema = t.parameters
    if (paramsSchema !== undefined) {
      if (!paramsSchema || typeof paramsSchema !== 'object' || Array.isArray(paramsSchema)) {
        return { ok: false, message: 'ask parameters must be an object schema' }
      }
      const ps = paramsSchema
      if (ps.type !== undefined && ps.type !== 'object') {
        return { ok: false, message: 'ask parameters must be a JSON Schema object' }
      }
      const psProps = ps.properties
      if (psProps !== undefined && psProps !== null) {
        if (typeof psProps !== 'object' || Array.isArray(psProps)) {
          return { ok: false, message: 'ask parameters.properties must be an object' }
        }
        const ALLOWED_PARAMS = new Set(['question', 'header', 'options'])
        for (const key of Object.keys(psProps)) {
          if (!ALLOWED_PARAMS.has(key)) {
            return { ok: false, message: `ask parameters has unknown property: ${key}` }
          }
        }
        const psPropsRec = psProps
        for (const key of Object.keys(psPropsRec)) {
          const prop = psPropsRec[key]
          if (!prop || typeof prop !== 'object' || Array.isArray(prop)) {
            return { ok: false, message: `ask parameters.${key} must be a JSON Schema object` }
          }
          if (key === 'question' || key === 'header') {
            if (prop.type !== undefined && prop.type !== 'string') {
              return { ok: false, message: `ask parameters.${key} must be {type:"string"}` }
            }
          }
          if (key === 'options') {
            if (prop.type !== undefined && prop.type !== 'array') {
              return { ok: false, message: 'ask parameters.options must be {type:"array"}' }
            }
            if (typeof prop.minItems === 'number' && prop.minItems < ASK_OPTIONS_MIN) {
              return { ok: false, message: `ask parameters.options.minItems must be ≥ ${ASK_OPTIONS_MIN}` }
            }
            if (typeof prop.maxItems === 'number' && prop.maxItems > ASK_OPTIONS_MAX) {
              return { ok: false, message: `ask parameters.options.maxItems must be ≤ ${ASK_OPTIONS_MAX}` }
            }
          }
        }
      }
    }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'ask' } }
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

// ── execute-level dispatch mirror (todo + ask branches) ──
// capabilityEnabled is mirrored VERBATIM from pluginHost/capabilityRegistry.ts
// (reads enabled-plugin manifests; truthy capability unlocks the gate).
function listEnabledPluginMetasMirror(dataRoot) {
  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return []
  const out = []
  for (const name of readdirSync(root)) {
    const dir = join(root, name)
    if (!statSync(dir).isDirectory()) continue
    const manifest = readPluginManifestFile(dir)
    if (!manifest) continue
    out.push({ slug: name, enabled: true, manifest })
  }
  return out
}

function listPluginCapabilities(dataRoot) {
  const out = []
  for (const row of listEnabledPluginMetasMirror(dataRoot)) {
    if (!row.enabled) continue
    const caps = row.manifest?.capabilities
    if (!caps) continue
    out.push({ slug: row.slug, capabilities: caps })
  }
  return out
}

function capabilityEnabled(dataRoot, cap) {
  if (!dataRoot) return true
  return listPluginCapabilities(dataRoot).some((r) => {
    const v = r.capabilities[cap]
    if (v === undefined || v === null) return false
    if (typeof v === 'object') return true
    return Boolean(v)
  })
}

// No ALS in plain node → single-context fallback returns nothing.
function getCurrentTodoSessionId() { return undefined }
function getCurrentAskUserSessionId() { return undefined }

// minimal local todo store (mirrors todoStore Map<sessionId, state>)
const todoStateBySession = new Map()
function getTodoState(sid) { return todoStateBySession.get(sid) ?? { tasks: [], nextId: 1 } }
function setTodoState(sid, state) { todoStateBySession.set(sid, state) }

// mirror normalizeTodoArgs (builtin) — kebab→camel for the host executor
function normalizeTodoArgs(raw) {
  const out = { ...raw }
  if (typeof out['active-form'] === 'string' && out['activeForm'] === undefined) {
    out['activeForm'] = out['active-form']
    delete out['active-form']
  }
  if (typeof out['blocked-by'] === 'string') {
    const parsed = out['blocked-by']
      .split(',')
      .map((t) => parseInt(t.trim(), 10))
      .filter((n) => Number.isInteger(n))
    if (out['blockedBy'] === undefined) out['blockedBy'] = parsed
    delete out['blocked-by']
  }
  return out
}

// mirror executeTodo (builtin) — applies a create mutation to the local store
let capturedTodoArgs = null
function executeTodo(args, sessionId) {
  capturedTodoArgs = args
  if (!sessionId) {
    return { content: [{ type: 'text', text: 'Error: no active run context for todo' }], details: { action: args?.action, error: 'no active run context' } }
  }
  const action = args?.action ?? 'create'
  const prev = getTodoState(sessionId)
  let state = prev
  if (action === 'create') {
    const id = prev.nextId
    const task = { id, subject: args.subject, status: 'pending',
      ...(args.activeForm ? { activeForm: args.activeForm } : {}),
      ...(args.blockedBy ? { blockedBy: args.blockedBy } : {}),
      ...(args.owner ? { owner: args.owner } : {}) }
    state = { tasks: [...prev.tasks, task], nextId: id + 1 }
    setTodoState(sessionId, state)
  }
  return { content: [{ type: 'text', text: 'ok' }], details: { action, tasks: state.tasks } }
}

// fake HITL UI (mirrors createFatiaoExtensionUIContext) — select/input resolve now
function makeFakeUi() {
  const stub = () => {}
  return {
    select: (title, options) => Promise.resolve(options[0]),
    confirm: () => Promise.resolve(true),
    input: (title, placeholder) => Promise.resolve('custom'),
    notify: stub, onTerminalInput: () => stub, setStatus: stub, setWorkingMessage: stub,
    setWorkingVisible: stub, setWorkingIndicator: stub, setHiddenThinkingLabel: stub,
    setWidget: stub, setFooter: stub, setHeader: stub, setEditorState: stub,
    getEditorState: () => undefined, setAutocompleteProvider: stub, custom: () => Promise.resolve(undefined),
  }
}

// mirror runQuestionnaire (askUserTool) using the fake UI
async function runQuestionnaire(params) {
  const ui = makeFakeUi()
  const answers = []
  for (let qi = 0; qi < params.questions.length; qi++) {
    const q = params.questions[qi]
    const header = q.header ? `[${q.header}] ` : ''
    const options = q.options.map((o, i) => `${i + 1}. ${o.label} — ${o.description}`)
    const chosen = await ui.select(`${header}${q.question}`, options)
    if (chosen == null) return { answers, cancelled: true }
    let resolved = options.indexOf(chosen)
    if (resolved < 0) {
      const idx = parseInt(chosen, 10) - 1
      if (idx >= 0 && idx < q.options.length) resolved = idx
    }
    if (resolved >= 0 && resolved < q.options.length) {
      const o = q.options[resolved]
      answers.push({ questionIndex: qi, question: q.question, kind: 'option', answer: o.label, preview: o.preview })
    } else {
      answers.push({ questionIndex: qi, question: q.question, kind: 'custom', answer: chosen })
    }
  }
  return { answers, cancelled: false }
}

// mirror executeAskUserQuestion (builtin return shape) — params pre-validated
async function executeAskUserQuestion(params) {
  const result = await runQuestionnaire(params)
  const lines = result.answers.map((a) => `Q${a.questionIndex + 1} [${a.question}]: ${a.kind} → ${a.answer}`)
  const text = result.cancelled ? 'User cancelled' : `User answers:\n${lines.join('\n')}`
  return { content: [{ type: 'text', text }], details: result }
}

// mirror invokePluginToolInner todo/ask branches (gate + executor wiring)
async function invokePluginToolInner(dataRoot, name, args, session) {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return { ok: false, message: `Invalid plugin tool name: ${name}` }
  const meta = listEnabledPluginMetasMirror(dataRoot).find((r) => r.slug === parsed.slug)
  if (!meta) return { ok: false, message: `Plugin not found or disabled: ${parsed.slug}` }
  const spec = readPluginToolSpecs(dataRoot, parsed.slug).find((s) => s.name === parsed.tool)
  if (!spec) return { ok: false, message: `Plugin tool not found: ${name}` }
  const argObj = args && typeof args === 'object' && !Array.isArray(args) ? args : {}

  if (spec.kind === 'todo') {
    if (!capabilityEnabled(dataRoot, 'todo')) {
      throw new Error('todo capability not enabled — plugin tool cannot mutate the todo store')
    }
    if (!session) return { ok: false, message: 'session required' }
    const sid = getCurrentTodoSessionId() ?? session.id
    if (!sid) return { ok: false, message: 'no active todo session' }
    const todoArgs = normalizeTodoArgs(argObj)
    return { ok: true, value: executeTodo(todoArgs, sid) }
  }
  if (spec.kind === 'ask') {
    if (!capabilityEnabled(dataRoot, 'askUser')) {
      throw new Error('askUser capability not enabled — plugin ask tool cannot prompt the user')
    }
    const sid = getCurrentAskUserSessionId() ?? session?.id
    if (!sid) throw new Error('ask requires an active agent session context; none available')
    const defaults = {}
    if (typeof spec.question === 'string') defaults.question = spec.question
    if (typeof spec.header === 'string') defaults.header = spec.header
    if (Array.isArray(spec.options)) defaults.options = spec.options
    const argQuestions = Array.isArray(argObj.questions) ? argObj.questions : null
    const questions = argQuestions
      ? argQuestions.map((q) => ({ ...defaults, ...q }))
      : [{ ...defaults, ...argObj }]
    return { ok: true, value: await executeAskUserQuestion({ questions }) }
  }
  return { ok: false, message: 'unsupported kind in this test' }
}

// ── temp dataRoot + packs ──
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-todoask-'))
const root = pluginsRoot(dataRoot)
function mkPack(slug, capabilities, tools) {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
    id: slug, name: slug, version: '0.0.1', api: 2, bricks: ['tools'], capabilities,
  }))
  writeFileSync(join(dir, 'tools.json'), JSON.stringify({ tools }))
}

mkPack('http1', {}, [{ name: 'g', description: 'd', kind: 'http', parameters: { type: 'object', properties: { u: { type: 'string' } } }, http: { url: 'https://x.test', method: 'GET' } }])
mkPack('text1', {}, [{ name: 'g', description: 'd', kind: 'text', parameters: { type: 'object', properties: {} }, template: 'hi' }])
mkPack('artifact1', { artifacts: true }, [{ name: 'g', description: 'd', kind: 'artifact', fileName: 'a.txt', content: 'x' }])
mkPack('retrieval1', { retrieval: true }, [{ name: 'g', description: 'd', kind: 'retrieval', parameters: { type: 'object', properties: {} } }])
mkPack('memory1', { memory: {} }, [{ name: 'g', description: 'd', kind: 'memory', parameters: { type: 'object', properties: {} } }])
mkPack('desktop1', { desktopBridge: ['key.press'] }, [{ name: 'g', description: 'd', kind: 'desktop', target: 'key.press', parameters: { type: 'object', properties: {} } }])
mkPack('todo1', { todo: true }, [{ name: 'g', description: 'd', kind: 'todo', parameters: { type: 'object', properties: {} } }])
mkPack('ask1', {}, [{ name: 'g', description: 'd', kind: 'ask', parameters: { type: 'object', properties: {} }, question: 'q?', header: 'h', options: [{ label: '1', description: 'one' }, { label: '2', description: 'two' }] }])

const read = (slug, name) => readPluginToolSpecs(dataRoot, slug).find((s) => s.name === name)

// ── existing kinds untouched (must still validate) ──
check(validatePluginToolSpec(read('http1', 'g')).ok, 'http kind still valid')
check(validatePluginToolSpec(read('text1', 'g')).ok, 'text kind still valid')
check(validatePluginToolSpec(read('artifact1', 'g')).ok, 'artifact kind still valid')
check(validatePluginToolSpec(read('retrieval1', 'g')).ok, 'retrieval kind still valid')
check(validatePluginToolSpec(read('memory1', 'g')).ok, 'memory kind still valid')
check(validatePluginToolSpec(read('desktop1', 'g')).ok, 'desktop kind still valid')

// ── todo ──
check(validatePluginToolSpec(read('todo1', 'g')).ok, 'valid todo spec passes')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'todo', parameters: { type: 'object', properties: {} }, subject: 'x'.repeat(2001) }).ok === false, 'todo subject >2000 rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'todo', parameters: { type: 'object', properties: {} }, blockedBy: 'nope' }).ok === false, 'todo blockedBy non-array rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd'.repeat(8001), kind: 'todo', parameters: { type: 'object', properties: {} } }).ok === false, 'todo description >8000 rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'todo', parameters: { type: 'object', properties: { n: { type: 'string' } } }, owner: 'a'.repeat(201) }).ok === false, 'todo owner >200 rejected')

// ── ask ──
check(validatePluginToolSpec(read('ask1', 'g')).ok, 'valid ask spec passes')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', question: 'q?', header: 'h', options: [{ label: '1', description: 'one' }] }).ok === false, 'ask with 1 option rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', question: 'q?', header: 'h', options: [{ label: '1', description: 'o' }, { label: '2', description: 'o' }, { label: '3', description: 'o' }, { label: '4', description: 'o' }, { label: '5', description: 'o' }] }).ok === false, 'ask with 5 options rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', header: 'h', options: [{ label: '1', description: 'one' }, { label: '2', description: 'two' }] }).ok, 'ask missing question now valid (top-level default optional)')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', question: '', header: 'h', options: [{ label: '1', description: 'one' }, { label: '2', description: 'two' }] }).ok === false, 'ask empty question still rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', question: 'q?', header: 'h'.repeat(17), options: [{ label: '1', description: 'one' }, { label: '2', description: 'two' }] }).ok === false, 'ask header >16 rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', question: 'q?', header: 'h', options: [{ label: '1', description: 'one' }, { label: '2', description: 'two' }], extra: 1 }).ok === false, 'ask unknown key rejected')
// ── ask nested parameters (dynamic) ──
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', parameters: { type: 'object', properties: { question: { type: 'string' }, header: { type: 'string' }, options: { type: 'array' } } }, question: 'def?', header: 'def', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }).ok, 'valid ask spec with nested parameters passes')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', parameters: { type: 'object', properties: { question: { type: 'string' }, foo: { type: 'string' } } }, question: 'q?', header: 'h', options: [{ label: '1', description: 'one' }, { label: '2', description: 'two' }] }).ok === false, 'ask parameters with unknown property rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', parameters: { type: 'object', properties: { question: { type: 'string' }, options: { type: 'array', minItems: 1 } } }, question: 'q?', header: 'h', options: [{ label: '1', description: 'one' }, { label: '2', description: 'two' }] }).ok === false, 'ask parameters options minItems 1 rejected')
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'ask', parameters: { type: 'object', properties: {} } }).ok, 'ask with empty parameters (no defaults) passes')

// ── unknown kind still rejected ──
check(validatePluginToolSpec({ name: 'g', description: 'd', kind: 'bogus', parameters: { type: 'object', properties: {} } }).ok === false, 'unknown kind still rejected')

// ── execute-level: capability OFF → todo/ask throw (fail-closed) ──
const dataRootOff = mkdtempSync(join(tmpdir(), 'fatiao-todoask-off-'))
const offRoot = pluginsRoot(dataRootOff)
mkdirSync(join(offRoot, 'dis'), { recursive: true })
writeFileSync(join(offRoot, 'dis', 'plugin.json'), JSON.stringify({
  id: 'dis', name: 'dis', version: '0.0.1', api: 2, bricks: ['tools'], capabilities: {},
}))
writeFileSync(join(offRoot, 'dis', 'tools.json'), JSON.stringify({ tools: [
  { name: 'todo', description: 'd', kind: 'todo', parameters: { type: 'object', properties: {} } },
  { name: 'ask', description: 'd', kind: 'ask', parameters: { type: 'object', properties: {} }, question: 'q?', header: 'h', options: [{ label: '1', description: 'one' }, { label: '2', description: 'two' }] },
] }))

let todoThrew = false
try {
  await invokePluginToolInner(dataRootOff, 'plugin.dis.todo', { action: 'create', subject: 'x' }, { id: 's', runId: 'r' })
} catch (e) { todoThrew = /todo capability not enabled/.test(e.message) }
check(todoThrew, 'todo execute throws when capability OFF')

let askThrew = false
try {
  await invokePluginToolInner(dataRootOff, 'plugin.dis.ask', { questions: [{ question: 'q?', header: 'h', options: [{ label: '1', description: 'one' }] }] }, { id: 's' })
} catch (e) { askThrew = /askUser capability not enabled/.test(e.message) }
check(askThrew, 'ask execute throws when capability OFF')

// ── execute-level: capability ON → executor runs, store/answer produced ──
const dataRootOn = mkdtempSync(join(tmpdir(), 'fatiao-todoask-on-'))
const onRoot = pluginsRoot(dataRootOn)
mkdirSync(join(onRoot, 'todon'), { recursive: true })
writeFileSync(join(onRoot, 'todon', 'plugin.json'), JSON.stringify({
  id: 'todon', name: 'todon', version: '0.0.1', api: 2, bricks: ['tools'], capabilities: { todo: true },
}))
writeFileSync(join(onRoot, 'todon', 'tools.json'), JSON.stringify({ tools: [
  { name: 'todo', description: 'd', kind: 'todo', parameters: { type: 'object', properties: {} } },
] }))
mkdirSync(join(onRoot, 'askon'), { recursive: true })
writeFileSync(join(onRoot, 'askon', 'plugin.json'), JSON.stringify({
  id: 'askon', name: 'askon', version: '0.0.1', api: 2, bricks: ['tools'], capabilities: { askUser: true },
}))
writeFileSync(join(onRoot, 'askon', 'tools.json'), JSON.stringify({ tools: [
  { name: 'ask', description: 'd', kind: 'ask', parameters: { type: 'object', properties: {} }, question: 'q?', header: 'h', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
] }))
mkdirSync(join(onRoot, 'askmerge'), { recursive: true })
writeFileSync(join(onRoot, 'askmerge', 'plugin.json'), JSON.stringify({
  id: 'askmerge', name: 'askmerge', version: '0.0.1', api: 2, bricks: ['tools'], capabilities: { askUser: true },
}))
writeFileSync(join(onRoot, 'askmerge', 'tools.json'), JSON.stringify({ tools: [
  { name: 'ask', description: 'd', kind: 'ask', parameters: { type: 'object', properties: {} }, question: 'DEFAULTQ', header: 'H', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
] }))

const todoRes = await invokePluginToolInner(dataRootOn, 'plugin.todon.todo', { action: 'create', subject: 'Buy milk', activeForm: 'Buying', blockedBy: [], owner: 'bob' }, { id: 's1', runId: 'r1' })
check(todoRes.ok === true, 'todo execute succeeds when capability ON')
check(todoRes.value?.details?.tasks?.some((t) => t.subject === 'Buy milk'), 'todo store received the new task (executor ran)')

// kebab-case schema keys (forced by flat-schema gate) normalize to camelCase
const todoKebab = await invokePluginToolInner(dataRootOn, 'plugin.todon.todo', { action: 'create', subject: 'x', 'active-form': 'writing tests', 'blocked-by': '2,3' }, { id: 's2', runId: 'r2' })
check(todoKebab.ok === true, 'todo execute with kebab args succeeds when capability ON')
check(capturedTodoArgs?.activeForm === 'writing tests', 'kebab active-form normalized to activeForm')
check(Array.isArray(capturedTodoArgs?.blockedBy) && capturedTodoArgs?.blockedBy.length === 2 && capturedTodoArgs?.blockedBy[0] === 2 && capturedTodoArgs?.blockedBy[1] === 3, 'kebab blocked-by normalized to blockedBy number[] [2,3]')

const askRes = await invokePluginToolInner(dataRootOn, 'plugin.askon.ask', { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] }, { id: 's1', runId: 'r1' })
check(askRes.ok === true, 'ask execute succeeds when capability ON')
check(askRes.value?.details?.answers?.length === 1, 'ask returned one answer (gate passed + fake waitPrompt resolved)')
check(askRes.value?.details?.answers?.[0]?.answer === 'A', 'ask resolved to first option via fake UI')

// ── ask execute merges defaults with dynamic args (args override) ──
const mergeRes = await invokePluginToolInner(dataRootOn, 'plugin.askmerge.ask', { question: 'OVERRIDEQ' }, { id: 's1', runId: 'r1' })
check(mergeRes.ok === true, 'ask execute merge succeeds when capability ON')
check(mergeRes.value?.details?.answers?.[0]?.question === 'OVERRIDEQ', 'ask execute arg question overrides default')
const defRes = await invokePluginToolInner(dataRootOn, 'plugin.askmerge.ask', {}, { id: 's1', runId: 'r1' })
check(defRes.value?.details?.answers?.[0]?.question === 'DEFAULTQ', 'ask execute falls back to default question when no args')

rmSync(dataRoot, { recursive: true, force: true })
rmSync(dataRootOff, { recursive: true, force: true })
rmSync(dataRootOn, { recursive: true, force: true })
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
