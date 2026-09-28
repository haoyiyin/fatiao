// tavern/agents.js — the six agent-seat tools declared in tools.json (status,
// card, world, group, bind, import). Pure ESM, node builtins only, no
// top-level await.
//
// A tool handler NEVER throws: it returns {ok:true,value} or {ok:false,message}
// so a bad argument reaches the model as data (never an unhandled rejection in
// pi). Validation is hand-written zod-style — no dependency. sessionId comes
// from the second argument (ctx) and is required for bind / world attach.

import { isAbsolute, resolve } from 'node:path'

import { normalizeCard } from './core/card.js'
import { normalizeBook } from './core/worldbook.js'
import { cardExportBuffer, parseResource, writeJailed, MAX_IMPORT_BYTES } from './importer.js'
import {
  readBytes,
  jsonArg,
  plain,
  isPlain,
  str,
  assertId,
  slug,
  uniqStrings,
  deepMerge,
  limitOf,
  isWithinAny,
  pushLog,
  stamp,
} from './store.js'

function ok(value) {
  return { ok: true, value }
}

function fail(e) {
  const message = e instanceof Error ? e.message : String(e)
  return { ok: false, message }
}

function missing(what) {
  return new Error(`${what} not found`)
}

function ctxSession(ctx) {
  return ctx && typeof ctx.sessionId === 'string' && ctx.sessionId ? ctx.sessionId : null
}

function ctxCwd(ctx) {
  return ctx && typeof ctx.cwd === 'string' && ctx.cwd ? ctx.cwd : null
}

function decodeBase64(text, label) {
  const cleaned = str(text).replace(/^data:[^;]+;base64,/, '').trim()
  if (!cleaned) throw new Error(`${label}: empty base64`)
  const buf = Buffer.from(cleaned, 'base64')
  if (!buf.length) throw new Error(`${label}: could not decode base64`)
  return buf
}

function readViaJail(p, cwd, roots) {
  const base = cwd || roots[roots.length - 1]
  const abs = isAbsolute(p) ? p : resolve(base, p)
  if (!isWithinAny(roots, abs)) throw new Error(`path escapes the workspace: ${p}`)
  const buf = readBytes(abs)
  if (!buf) throw new Error(`could not read file: ${p}`)
  return { buf, abs }
}

async function fetchBytes(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error('url: must be http(s)')
  const res = await fetch(url)
  if (!res.ok) throw new Error(`fetch failed: HTTP ${res.status}`)
  const ab = await res.arrayBuffer()
  if (ab.byteLength > MAX_IMPORT_BYTES) throw new Error(`file too large (${ab.byteLength} bytes)`)
  return { buf: Buffer.from(ab), abs: url }
}

/**
 * Build the six tool handlers.
 * @param {object} deps
 * @param {object} deps.lib the store object layer (createLibrary)
 * @param {() => string} deps.getDataDir
 */
export function createTools({ lib, getDataDir }) {
  // ── status ────────────────────────────────────────────────────────────────

  function toolStatus(_args, ctx) {
    try {
      const sessionId = ctxSession(ctx)
      const cards = lib.listCards()
      const worlds = lib.listWorlds()
      const groups = lib.listGroups().map((g) => ({
        id: g.id,
        name: g.name,
        memberCount: g.members.length,
        members: g.members,
      }))
      return ok({
        sessionId,
        binding: sessionId ? lib.bindingFor(sessionId) : null,
        counts: { cards: cards.length, worlds: worlds.length, groups: groups.length },
        cards: cards.map((c) => ({ id: c.id, name: c.name, hasAvatar: c.hasAvatar, hasGreeting: c.hasGreeting })),
        worlds: worlds.map((w) => ({ id: w.id, name: w.name, entryCount: w.entryCount })),
        groups,
      })
    } catch (e) {
      return fail(e)
    }
  }

  // ── card ──────────────────────────────────────────────────────────────────

  function cardList(args) {
    const query = str(args.query).toLowerCase()
    let cards = lib.listCards()
    if (query) cards = cards.filter((c) => c.name.toLowerCase().includes(query))
    const limit = limitOf(args.limit, 100)
    return ok({ cards: cards.slice(0, limit), total: cards.length })
  }

  function cardGet(args) {
    const id = assertId(args.id)
    const rec = lib.readCard(id)
    if (!rec) throw missing('character card')
    const data = rec.envelope.data
    return ok({
      id,
      spec: rec.envelope.spec,
      card: rec.envelope,
      name: str(data.name, id),
      greeting: str(data.first_mes),
      alternateGreetings: Array.isArray(data.alternate_greetings) ? data.alternate_greetings : [],
      hasAvatar: rec.hasAvatar,
    })
  }

  function cardCreate(args) {
    if (!str(args.name).trim()) throw new Error('name: required for create')
    const base = jsonArg(args['card-json'], 'card-json')
    const envelope = normalizeCard(base === null ? {} : base)
    envelope.data.name = str(args.name)
    const id = lib.uniqueCardId(slug(envelope.data.name, 'card'))
    lib.writeCardRecord(id, envelope)
    return ok({ id, name: str(envelope.data.name, id) })
  }

  function cardUpdate(args) {
    const id = assertId(args.id)
    const rec = lib.readCard(id)
    if (!rec) throw missing('character card')
    const patch = jsonArg(args['card-json'], 'card-json')
    let data = rec.envelope.data
    if (patch !== null) {
      const patchData = isPlain(patch.data) && (patch.spec || patch.data) ? patch.data : plain(patch)
      data = deepMerge(data, patchData)
    }
    if (str(args.name).trim()) data = { ...data, name: args.name }
    const envelope = normalizeCard({ spec: rec.envelope.spec, spec_version: rec.envelope.spec_version, data })
    lib.writeCardRecord(id, envelope)
    return ok({ id, name: str(envelope.data.name, id) })
  }

  function cardDelete(args) {
    return ok(lib.deleteCard(assertId(args.id)))
  }

  function cardImport(args) {
    const raw = args['card-json']
    if (raw === undefined || raw === null || raw === '') throw new Error('card-json: required for import')
    const text = String(raw).trim()
    const buf = text.startsWith('{') || text.startsWith('[') ? Buffer.from(text, 'utf8') : decodeBase64(text, 'card-json')
    const parsed = parseResource(buf, args.filename, 'card')
    const result = importParsed(parsed)
    return ok({ kind: 'card', ...result })
  }

  function cardExport(args, ctx) {
    const id = assertId(args.id)
    const rec = lib.readCard(id)
    if (!rec) throw missing('character card')
    const format = args.format || 'png'
    if (!['png', 'json', 'charx'].includes(format)) throw new Error('format: must be png|json|charx')
    const spec = args.spec === 'v2' || args.spec === 'v3' ? args.spec : undefined
    const avatar = rec.hasAvatar ? readBytes(`${rec.dir}/avatar.png`) : null
    const { buffer, ext } = cardExportBuffer(rec.envelope, { format, spec, avatarPng: avatar || undefined })
    const filename = `${slug(rec.envelope.data.name, id)}.${ext}`
    const outPath = str(args['out-path']) || filename
    const target = writeJailed(outPath, buffer, { cwd: ctxCwd(ctx), dataDir: getDataDir() })
    return ok({ id, path: target, filename, bytes: buffer.length })
  }

  function toolCard(args, ctx) {
    try {
      const a = plain(args)
      switch (a.action) {
        case 'list':
          return cardList(a)
        case 'get':
          return cardGet(a)
        case 'create':
          return cardCreate(a)
        case 'update':
          return cardUpdate(a)
        case 'delete':
          return cardDelete(a)
        case 'import':
          return cardImport(a)
        case 'export':
          return cardExport(a, ctx)
        default:
          return fail(`card: unknown action '${str(a.action)}'`)
      }
    } catch (e) {
      return fail(e)
    }
  }

  // ── world ─────────────────────────────────────────────────────────────────

  function worldList(args) {
    const query = str(args.query).toLowerCase()
    let worlds = lib.listWorlds()
    if (query) worlds = worlds.filter((w) => w.name.toLowerCase().includes(query))
    const limit = limitOf(args.limit, 100)
    return ok({ worlds: worlds.slice(0, limit), total: worlds.length })
  }

  function worldGet(args) {
    return ok(lib.getWorld(assertId(args.id)))
  }

  function worldCreate(args) {
    if (!str(args.name).trim()) throw new Error('name: required for create')
    const input = jsonArg(args['world-json'], 'world-json')
    const book = lib.bookFromInput(input === null ? {} : input)
    book.name = str(args.name)
    const id = slug(book.name, 'world')
    lib.saveWorld({ id, book })
    return ok({ id, name: str(book.name, id), entryCount: book.entries.length })
  }

  function worldUpdate(args) {
    const id = assertId(args.id)
    const existing = lib.readWorld(id)
    if (!existing) throw missing('world book')
    const patch = jsonArg(args['world-json'], 'world-json')
    let merged = existing
    if (patch !== null) {
      const patchBook = isPlain(patch.data) ? patch.data : patch
      merged = deepMerge(existing, plain(patchBook))
    }
    if (str(args.name).trim()) merged = { ...merged, name: args.name }
    const book = normalizeBook(merged)
    lib.saveWorld({ id, book })
    return ok({ id, name: str(book.name, id), entryCount: book.entries.length })
  }

  function worldDelete(args) {
    return ok(lib.deleteWorld(assertId(args.id)))
  }

  function worldAttach(args, ctx) {
    const sessionId = ctxSession(ctx)
    if (!sessionId) return fail('no active session: sessionId unavailable')
    const id = assertId(args.id)
    if (!lib.readWorld(id)) throw missing('world book')
    const binding = lib.updateBinding(sessionId, (current) => ({
      ...current,
      worldIds: uniqStrings([...(current.worldIds || []), id]),
    }))
    return ok({ sessionId, worldIds: binding ? binding.worldIds || [] : [] })
  }

  function worldDetach(args, ctx) {
    const sessionId = ctxSession(ctx)
    if (!sessionId) return fail('no active session: sessionId unavailable')
    const id = assertId(args.id)
    const binding = lib.updateBinding(sessionId, (current) => ({
      ...current,
      worldIds: (current.worldIds || []).filter((w) => w !== id),
    }))
    return ok({ sessionId, worldIds: binding ? binding.worldIds || [] : [] })
  }

  function worldExport(args, ctx) {
    const id = assertId(args.id)
    const book = lib.readWorld(id)
    if (!book) throw missing('world book')
    const buffer = Buffer.from(lib.bookToStJson(book), 'utf8')
    const outPath = str(args['out-path']) || `${slug(book.name, id)}.json`
    const target = writeJailed(outPath, buffer, { cwd: ctxCwd(ctx), dataDir: getDataDir() })
    return ok({ id, path: target, bytes: buffer.length })
  }

  function toolWorld(args, ctx) {
    try {
      const a = plain(args)
      switch (a.action) {
        case 'list':
          return worldList(a)
        case 'get':
          return worldGet(a)
        case 'create':
          return worldCreate(a)
        case 'update':
          return worldUpdate(a)
        case 'delete':
          return worldDelete(a)
        case 'attach':
          return worldAttach(a, ctx)
        case 'detach':
          return worldDetach(a, ctx)
        case 'export':
          return worldExport(a, ctx)
        default:
          return fail(`world: unknown action '${str(a.action)}'`)
      }
    } catch (e) {
      return fail(e)
    }
  }

  // ── group ─────────────────────────────────────────────────────────────────

  function groupList(args) {
    const query = str(args.query).toLowerCase()
    let groups = lib.listGroups()
    if (query) groups = groups.filter((g) => g.name.toLowerCase().includes(query))
    const limit = limitOf(args.limit, 100)
    return ok({ groups: groups.slice(0, limit), total: groups.length })
  }

  function groupGet(args) {
    return ok(lib.getGroup(assertId(args.id)))
  }

  function groupCreate(args) {
    if (!str(args.name).trim()) throw new Error('name: required for create')
    const input = jsonArg(args['group-json'], 'group-json')
    const merged = { ...plain(input), name: str(args.name) }
    const id = slug(merged.name, 'group')
    lib.saveGroup({ id, group: merged })
    const group = lib.readGroup(id)
    return ok({ id, name: group.name, members: group.members })
  }

  function groupUpdate(args) {
    const id = assertId(args.id)
    const existing = lib.readGroup(id)
    if (!existing) throw missing('group')
    const patch = jsonArg(args['group-json'], 'group-json')
    let merged = existing
    if (patch !== null) merged = deepMerge(existing, plain(patch))
    if (str(args.name).trim()) merged = { ...merged, name: args.name }
    lib.saveGroup({ id, group: merged })
    const group = lib.readGroup(id)
    return ok({ id, name: group.name, members: group.members })
  }

  function groupDelete(args) {
    return ok(lib.deleteGroup(assertId(args.id)))
  }

  function toolGroup(args, ctx) {
    try {
      const a = plain(args)
      switch (a.action) {
        case 'list':
          return groupList(a)
        case 'get':
          return groupGet(a)
        case 'create':
          return groupCreate(a)
        case 'update':
          return groupUpdate(a)
        case 'delete':
          return groupDelete(a)
        default:
          return fail(`group: unknown action '${str(a.action)}'`)
      }
    } catch (e) {
      return fail(e)
    }
  }

  // ── bind ──────────────────────────────────────────────────────────────────

  function toolBind(args, ctx) {
    try {
      const a = plain(args)
      const sessionId = ctxSession(ctx)
      if (!sessionId) return fail('no active session: sessionId unavailable')
      const action = a.action || 'get'
      if (action === 'get') return ok({ sessionId, binding: lib.bindingFor(sessionId) })
      if (action === 'bind') {
        const cardId = str(a['card-id']).trim()
        const groupId = str(a['group-id']).trim()
        if (!cardId && !groupId) return fail('bind: card-id or group-id required')
        const binding = lib.bind({
          sessionId,
          cardId: cardId || undefined,
          groupId: groupId || undefined,
          personaDescription: typeof a['persona-text'] === 'string' ? a['persona-text'] : undefined,
          presetId: str(a['preset-id']).trim() || undefined,
        })
        return ok({ sessionId, binding })
      }
      if (action === 'unbind') {
        const binding = lib.unbind({
          sessionId,
          clear: a.clear === 'all' ? 'all' : undefined,
          cardId: str(a['card-id']).trim(),
          groupId: str(a['group-id']).trim(),
          presetId: str(a['preset-id']).trim(),
        })
        return ok({ sessionId, binding })
      }
      return fail(`bind: unknown action '${str(action)}'`)
    } catch (e) {
      return fail(e)
    }
  }

  // ── import ────────────────────────────────────────────────────────────────

  /** Persist a parsed resource and answer {kind,id,name} (shared with services). */
  function importParsed(parsed, nameOverride) {
    if (parsed.kind === 'card') {
      const envelope = normalizeCard(parsed.card)
      if (nameOverride) envelope.data.name = str(nameOverride)
      // A card without a name falls back to the file name; a blank import would
      // otherwise land as an unnameable row (and slug() to the shared `card` id).
      if (!str(envelope.data.name).trim()) {
        const fromFile = str(parsed.filename).replace(/\.[a-z0-9]{1,8}$/i, '')
        envelope.data.name = str(fromFile).trim() || '未命名角色'
      }
      const id = lib.uniqueCardId(slug(envelope.data.name, 'card'))
      const extra = {}
      if (parsed.avatarPng) extra.avatarPng = parsed.avatarPng
      lib.writeCardRecord(id, envelope, extra)
      return { kind: 'card', id, name: str(envelope.data.name, id) }
    }
    const book = normalizeBook(parsed.book)
    if (nameOverride) book.name = str(nameOverride)
    const id = lib.uniqueWorldId(slug(book.name, 'world'))
    lib.saveWorld({ id, book })
    return { kind: 'world', id, name: str(book.name, id) }
  }

  async function toolImport(args, ctx) {
    try {
      const a = plain(args)
      const kind = a.kind === 'card' || a.kind === 'world' ? a.kind : 'auto'
      const cwd = ctxCwd(ctx)
      const roots = [cwd, getDataDir()].filter(Boolean)
      let buf
      let filename
      if (str(a.path)) {
        const read = readViaJail(a.path, cwd, roots)
        buf = read.buf
        filename = str(a.filename) || read.abs
      } else if (str(a.url)) {
        const fetched = await fetchBytes(a.url)
        buf = fetched.buf
        filename = str(a.filename) || fetched.abs
      } else {
        return fail('import: path or url required')
      }
      const parsed = parseResource(buf, filename, kind)
      const result = importParsed(parsed, str(a.name) || undefined)
      pushLog(`${stamp()} import ${result.kind} ${result.id} (${result.name})`)
      return ok({ kind: result.kind, id: result.id, name: result.name })
    } catch (e) {
      return fail(e)
    }
  }

  return {
    toolStatus,
    toolCard,
    toolWorld,
    toolGroup,
    toolBind,
    toolImport,
    importParsed,
    readViaJail,
    fetchBytes,
  }
}
