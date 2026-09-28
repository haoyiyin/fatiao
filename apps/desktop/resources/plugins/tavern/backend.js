// tavern/backend.js — tavern pack entry point. Pure ESM, node builtins only,
// no top-level await, no dependencies. Loaded by the host's
// pluginRuntime.loadPackBackend via pathToFileURL, which calls register(bridge)
// once (and again on every reload).
//
// It wires three collaborators:
//   ./store.js    atomic IO, tolerant reads, the log ring and small helpers
//   ./library.js  the object layer (cards / worlds / presets / groups /
//                 persona / bindings) built over store.js
//   ./agents.js   the six agent-seat tools declared in tools.json
// plus the bits that only make sense at the entry point: data-root resolution,
// the renderer-facing services, the register* wiring and the app-ready hook.
//
// Two surfaces are exposed:
//   bridge.registerService(name, fn)   UI half reaches these with
//                                      ctx.host.call(name, args); the generic
//                                      PORT A envelope turns a returned value
//                                      into {ok:true,value} and a thrown Error
//                                      into {ok:false,message}.
//   bridge.registerTool(name, fn)      the six tools; a handler never throws
//                                      (see agents.js) and answers
//                                      {ok:true,value} / {ok:false,message}.
//
// Data lives under <dataRoot>/agent/plugins/<slug>/data (the host supplies the
// root through FATIAO_DATA_ROOT or the setDataRoot service).

import { join } from 'node:path'

import { readBytes, warn, pushLog, listLogs, stamp, slug, readRecentHistory, writeJson } from './store.js'
import { createLibrary } from './library.js'
import { createTools } from './agents.js'
import { parseResource, cardExportBuffer } from './importer.js'
import { assemble } from './core/pipeline.js'

let SLUG = 'tavern'
let DATA_ROOT = ''

export function register(bridge) {
  SLUG = bridge && typeof bridge.slug === 'string' && bridge.slug ? bridge.slug : 'tavern'
  const envRoot = (process.env['FATIAO_DATA_ROOT'] || '').trim()
  if (envRoot) DATA_ROOT = envRoot
  // The worker-seat bridge passes its root as a property and never calls
  // setDataRoot — without this the pack's services would throw in that seat.
  if (!DATA_ROOT && bridge && typeof bridge.dataRoot === 'string') DATA_ROOT = bridge.dataRoot

  const getDataRoot = () => {
    if (!DATA_ROOT) throw new Error('tavern: dataRoot not initialized')
    return DATA_ROOT
  }
  const getDataDir = () => join(getDataRoot(), 'agent', 'plugins', SLUG, 'data')

  const lib = createLibrary({ getDataDir, getDataRoot })
  const tools = createTools({ lib, getDataDir })

  // ── UI-facing services ────────────────────────────────────────────────────

  function serviceImportCardFile(args = {}) {
    const p = typeof args.path === 'string' ? args.path : ''
    if (!p) throw new Error('importCardFile: path required')
    const buf = readBytes(p)
    if (!buf) throw new Error(`could not read file: ${p}`)
    return tools.importParsed(parseResource(buf, p, 'card'))
  }

  function serviceImportCardData(args = {}) {
    const cleaned = String(args.base64 || '').replace(/^data:[^;]+;base64,/, '').trim()
    if (!cleaned) throw new Error('importCardData: base64 required')
    const buf = Buffer.from(cleaned, 'base64')
    if (!buf.length) throw new Error('importCardData: could not decode base64')
    return tools.importParsed(parseResource(buf, args.filename, 'card'))
  }

  function serviceExportCard(args = {}) {
    const id = typeof args.id === 'string' ? args.id : ''
    if (!id) throw new Error('exportCard: id required')
    const rec = lib.getCard(id)
    const format = args.format || 'png'
    const spec = args.spec === 'v2' || args.spec === 'v3' ? args.spec : undefined
    const avatar = rec.hasAvatar ? readBytes(join(getDataDir(), 'characters', id, 'avatar.png')) : null
    const { buffer, ext } = cardExportBuffer(rec.card, { format, spec, avatarPng: avatar || undefined })
    return { base64: buffer.toString('base64'), filename: `${slug(rec.card.data.name, id)}.${ext}` }
  }

  function serviceImportWorld(args = {}) {
    let buf
    let filename
    if (args.path) {
      buf = readBytes(args.path)
      if (!buf) throw new Error(`could not read file: ${args.path}`)
      filename = args.filename || args.path
    } else if (args.base64) {
      const cleaned = String(args.base64).replace(/^data:[^;]+;base64,/, '').trim()
      if (!cleaned) throw new Error('importWorld: empty base64')
      buf = Buffer.from(cleaned, 'base64')
      filename = args.filename || 'world.json'
    } else {
      throw new Error('importWorld: path or base64 required')
    }
    return tools.importParsed(parseResource(buf, filename, 'world'))
  }

  function servicePreview(args = {}) {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId : ''
    if (!sessionId) throw new Error('preview: sessionId required')
    const input = lib.buildAssembleInput(sessionId)
    const result = assemble(input)
    const diag = result.diagnostics || {}
    const wi = diag.wi && Array.isArray(diag.wi.matched) ? diag.wi.matched.length : 0
    const chars = diag.budget ? diag.budget.chars : 0
    const line =
      `${stamp()} assemble session=${sessionId} cards=${input.cards.length} worlds=${input.worlds.length} ` +
      `blocks=${(diag.blocks || []).length} wi=${wi} chars=${chars}`
    pushLog(line)
    warn(line)
    return { system: result.system, messages: result.messages, diagnostics: result.diagnostics }
  }

  bridge.registerService('setDataRoot', (args) => {
    const root = args && typeof args.root === 'string' ? args.root.trim() : ''
    if (root) DATA_ROOT = root
    return { ok: true }
  })

  bridge.registerService('status', () => lib.status())
  bridge.registerService('listCards', () => lib.listCards())
  bridge.registerService('getCard', (args) => lib.getCard((args && args.id)))
  bridge.registerService('saveCard', (args) => lib.saveCard(args || {}))
  bridge.registerService('deleteCard', (args) => lib.deleteCard((args && args.id)))
  bridge.registerService('importCardFile', (args) => serviceImportCardFile(args || {}))
  bridge.registerService('importCardData', (args) => serviceImportCardData(args || {}))
  bridge.registerService('exportCard', (args) => serviceExportCard(args || {}))
  bridge.registerService('importWorld', (args) => serviceImportWorld(args || {}))
  bridge.registerService('listWorlds', () => lib.listWorlds())
  bridge.registerService('getWorld', (args) => lib.getWorld((args && args.id)))
  bridge.registerService('saveWorld', (args) => lib.saveWorld(args || {}))
  bridge.registerService('deleteWorld', (args) => lib.deleteWorld((args && args.id)))
  bridge.registerService('listPresets', () => lib.listPresets())
  bridge.registerService('getPreset', (args) => lib.getPreset((args && args.id)))
  bridge.registerService('savePreset', (args) => lib.savePreset(args || {}))
  bridge.registerService('deletePreset', (args) => lib.deletePreset((args && args.id)))
  bridge.registerService('listGroups', () => lib.listGroups())
  bridge.registerService('getGroup', (args) => lib.getGroup((args && args.id)))
  bridge.registerService('saveGroup', (args) => lib.saveGroup(args || {}))
  bridge.registerService('deleteGroup', (args) => lib.deleteGroup((args && args.id)))
  bridge.registerService('listPersonas', () => [lib.readPersona()])
  bridge.registerService('savePersona', (args) => lib.savePersona(args || {}))
  bridge.registerService('getBindings', () => lib.readBindings())
  bridge.registerService('bind', (args) => lib.bind(args || {}))
  bridge.registerService('unbind', (args) => lib.unbind(args || {}))
  bridge.registerService('preview', (args) => servicePreview(args || {}))
  bridge.registerService('listLogs', () => ({ lines: listLogs() }))
  bridge.registerService('lastUserText', (args) => serviceLastUserText(args || {}))
  bridge.registerService('speakNext', (args) => serviceSpeakNext(args || {}))

  // Last user message text — the composer's "regenerate" path re-sends it with
  // `editLastUser: true`, so the renderer needs the exact text it was sent with.
  function serviceLastUserText(args) {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId : ''
    if (!sessionId) throw new Error('lastUserText: sessionId required')
    const history = readRecentHistory(getDataRoot(), sessionId, 60)
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const row = history[i]
      if (row && row.role === 'user' && typeof row.content === 'string' && row.content.trim() !== '') {
        return { text: row.content }
      }
    }
    return { text: '' }
  }

  // Force the next group turn onto one member. The pi-extension runs in the pi
  // seat (main OR sandbox worker) where pack services are unreachable, so the
  // hand-off is a file it already knows how to read: runtime/next-speaker.json.
  // The consumer treats `id` as one-shot, so a stale file never re-forces.
  function serviceSpeakNext(args) {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId : ''
    const memberId = typeof args.memberId === 'string' ? args.memberId : ''
    if (!sessionId) throw new Error('speakNext: sessionId required')
    if (!memberId) throw new Error('speakNext: memberId required')
    // A foreign member id used to be accepted (and burned the one-shot override,
    // so the next turn silently fell back to a random speaker).
    const binding = lib.readBindings()[sessionId]
    const groupId = binding && typeof binding.groupId === 'string' ? binding.groupId : ''
    if (!groupId) throw new Error('speakNext: this session is not bound to a group')
    const group = lib.getGroup(groupId).group
    const ids = (group && Array.isArray(group.members) ? group.members : []).map((m) =>
      typeof m === 'string' ? m : m && (m.id || m.cardId),
    )
    if (!ids.includes(memberId)) throw new Error('speakNext: member is not in this group')
    const file = join(getDataDir(), 'runtime', 'next-speaker.json')
    writeJson(file, { sessionId, memberId, id: stamp() + '-' + Math.random().toString(36).slice(2, 10), ts: Date.now() })
    return { ok: true }
  }

  // ── agent-seat tools (frozen names from tools.json) ───────────────────────

  bridge.registerTool('status', tools.toolStatus)
  bridge.registerTool('card', tools.toolCard)
  bridge.registerTool('world', tools.toolWorld)
  bridge.registerTool('group', tools.toolGroup)
  bridge.registerTool('bind', tools.toolBind)
  bridge.registerTool('import', tools.toolImport)

  // ── lifecycle ─────────────────────────────────────────────────────────────
  // Guarded: the worker-seat bridge gained `onLifecycle` later than the main
  // bridge, and an unguarded call threw at load, which dropped every tavern
  // tool in the sandbox seat (the default for chat runs).
  if (typeof bridge.onLifecycle === 'function') {
    bridge.onLifecycle((event) => {
      if (!event || event.type !== 'app-ready') return
      try {
        if (DATA_ROOT) lib.ensureStore()
      } catch (e) {
        warn(`app-ready init failed: ${e instanceof Error ? e.message : e}`)
      }
    })
  }
}
