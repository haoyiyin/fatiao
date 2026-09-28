// tavern/library.js — the tavern store's object layer: cards, worlds, presets,
// groups, the single persona and the per-session bindings. Pure ESM, node
// builtins only, no top-level await. All persistence goes through ./store.js
// (atomic writes, tolerant reads); all shapes go through ./core/*. This module
// owns the normalization rules, so backend.js / agents.js stay thin.
//
// createLibrary({ getDataDir, getDataRoot }) closes over accessors so the data
// root may be (re)injected by the host at any time via setDataRoot.

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import {
  ensureDirs,
  readJson,
  readBytes,
  writeAtomic,
  writeJson,
  removePath,
  listNames,
  isDir,
  isSafeId,
  slug,
  uniqueId,
  warn,
  pushLog,
  stamp,
  deepMerge,
  uniqStrings,
  plain,
  isPlain,
  str,
  assertId,
  assertString,
  originalNameFor,
  readRecentHistory,
} from './store.js'

import { normalizeCard, isPng } from './core/card.js'
import { normalizeBook, bookToStJson } from './core/worldbook.js'
import { normalizePreset, defaultPreset } from './core/preset.js'

const DEFAULT_PRESET_ID = 'default'
const GROUP_ORDER_MODES = ['manual', 'list', 'pooled', 'natural']

function missing(what) {
  return new Error(`${what} not found`)
}

function existsSyncSafe(p) {
  try {
    return existsSync(p)
  } catch {
    return false
  }
}

function decodeB64(text, label) {
  const cleaned = str(text).replace(/^data:[^;]+;base64,/, '').trim()
  if (!cleaned) throw new Error(`${label}: empty base64`)
  const buf = Buffer.from(cleaned, 'base64')
  if (!buf.length) throw new Error(`${label}: could not decode base64`)
  return buf
}

export function createLibrary({ getDataDir, getDataRoot }) {
  const at = (...parts) => join(getDataDir(), ...parts)

  // ── layout ────────────────────────────────────────────────────────────────

  function ensureStore() {
    ensureDirs(getDataDir())
    const defaults = [
      [at('presets', `${DEFAULT_PRESET_ID}.json`), defaultPreset()],
      [at('bindings.json'), {}],
      [at('personas.json'), { name: '', description: '' }],
      [at('settings.json'), {}],
    ]
    for (const [file, value] of defaults) {
      if (!existsSyncSafe(file)) writeJson(file, value)
    }
    // Keep the pi-extension aggregate in step with a freshly created store.
    if (!existsSyncSafe(at('library.json'))) mirrorLibrary()
  }

  function loadJson(file, fallback, label) {
    const r = readJson(file, fallback)
    if (r.bad) warn(`${label}: corrupt JSON ignored (${file})`)
    return r.value
  }

  function listFileIds(dir) {
    return listNames(dir)
      .filter((n) => n.toLowerCase().endsWith('.json'))
      .map((n) => n.slice(0, -'.json'.length))
      .filter(isSafeId)
  }

  // ── aggregate mirror ─────────────────────────────────────────────────────
  // tavern/pi-extension.js assembles prompts from inside pi's own process (the
  // sandbox worker too, where pack services are unreachable), so it reads a
  // single aggregate file at dataDir/library.json instead of the per-entity
  // files this layer owns. Rebuild that mirror after every mutation: the
  // per-entity files stay the source of truth, the aggregate is a projection.
  // Shape (frozen by pi-extension.loadLibrary):
  //   { cards:[{id,card}], worlds:[{id,book}], groups:[group],
  //     presets:[{id,preset}], personas:[{id,name,description}] }
  function mirrorLibrary() {
    const cards = []
    for (const meta of listCards()) {
      const rec = readCard(meta.id)
      if (rec) cards.push({ id: meta.id, name: str(rec.envelope.data.name, meta.id), card: rec.envelope })
    }
    const worlds = []
    for (const id of listFileIds(at('worlds'))) {
      const book = readWorld(id)
      if (book) worlds.push({ id, name: str(book.name, id), book })
    }
    const groups = []
    for (const id of listFileIds(at('groups'))) {
      const group = readGroup(id)
      if (group) groups.push(group)
    }
    const presets = []
    for (const id of listFileIds(at('presets'))) {
      const preset = readPreset(id)
      if (preset) presets.push({ id, name: str(preset.name, id), preset })
    }
    const persona = readPersona()
    const personas = persona.name || persona.description ? [{ id: 'default', name: persona.name, description: persona.description }] : []
    writeJson(at('library.json'), { cards, worlds, groups, presets, personas })
  }

  // ── cards ─────────────────────────────────────────────────────────────────

  function cardDir(id) {
    return at('characters', id)
  }

  function readCard(id) {
    if (!isSafeId(id)) return null
    const value = loadJson(at('characters', id, 'card.json'), null, `characters/${id}/card.json`)
    if (!value) return null
    let envelope
    try {
      envelope = normalizeCard(value)
    } catch (e) {
      warn(`characters/${id}: card.json rejected (${e instanceof Error ? e.message : e})`)
      return null
    }
    return { id, envelope, dir: cardDir(id), hasAvatar: existsSyncSafe(at('characters', id, 'avatar.png')) }
  }

  function cardMeta(id) {
    const rec = readCard(id)
    if (!rec) return null
    const data = rec.envelope.data
    return {
      id,
      name: str(data.name, id),
      description: str(data.description),
      hasAvatar: rec.hasAvatar,
      hasGreeting:
        str(data.first_mes).trim() !== '' ||
        (Array.isArray(data.alternate_greetings) && data.alternate_greetings.length > 0),
      tags: Array.isArray(data.tags) ? data.tags : [],
    }
  }

  function listCards() {
    return listNames(at('characters'))
      .filter((n) => isDir(at('characters'), n) && isSafeId(n))
      .map(cardMeta)
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  function writeCardRecord(id, envelope, extra = {}) {
    ensureDirs(getDataDir())
    writeJson(at('characters', id, 'card.json'), envelope)
    if (extra.avatarPng) {
      if (!isPng(extra.avatarPng)) throw new Error('avatar: not a PNG')
      writeAtomic(at('characters', id, 'avatar.png'), extra.avatarPng)
    }
    if (extra.original) {
      writeAtomic(at('characters', id, originalNameFor(extra.originalName)), extra.original)
    }
    pushLog(`${stamp()} save card ${id} (${str(envelope.data.name, id)})`)
    mirrorLibrary()
    return { id, name: str(envelope.data.name, id) }
  }

  /**
   * First free `<base>[-n]` id. `slug()` strips non-ASCII, so every Chinese name
   * collapses to the same fallback (`card` / `world` / `group`) — without this
   * the second import silently OVERWROTE the first one (data loss, confirmed by
   * the user-simulation review). An explicit id still overwrites on purpose.
   */
  function freeId(base, taken) {
    if (!taken(base)) return base
    for (let i = 2; i < 500; i += 1) {
      const candidate = `${base}-${i}`
      if (!taken(candidate)) return candidate
    }
    return uniqueId(base)
  }

  function uniqueCardId(base) {
    return freeId(base, (id) => existsSyncSafe(cardDir(id)))
  }
  function uniqueWorldId(base) {
    return freeId(base, (id) => existsSyncSafe(worldFile(id)))
  }
  function uniqueGroupId(base) {
    return freeId(base, (id) => existsSyncSafe(groupFile(id)))
  }
  function uniquePresetId(base) {
    return freeId(base, (id) => existsSyncSafe(presetFile(id)))
  }

  function saveCard(args = {}) {
    const id = str(args.id) ? assertId(args.id) : null
    const envelope = normalizeCard(args.card === undefined ? {} : args.card)
    // The UI sends the display name both inside card.data and as a top-level
    // `name`; honour the explicit one so a bare {name} still works.
    if (str(args.name).trim()) envelope.data.name = str(args.name)
    if (!str(envelope.data.name).trim()) throw new Error('名字不能为空')
    const target = id ?? uniqueCardId(slug(envelope.data.name, 'card'))
    const extra = {}
    if (args.avatarPngBase64) extra.avatarPng = decodeB64(args.avatarPngBase64, 'avatarPngBase64')
    if (args.originalBase64) {
      extra.original = decodeB64(args.originalBase64, 'originalBase64')
      extra.originalName = args.originalName
    }
    return writeCardRecord(target, envelope, extra)
  }

  function getCard(id) {
    const rec = readCard(assertId(id))
    if (!rec) throw missing('character card')
    const avatar = rec.hasAvatar ? readBytes(at('characters', id, 'avatar.png')) : null
    return {
      id,
      card: rec.envelope,
      name: str(rec.envelope.data.name, id),
      hasAvatar: rec.hasAvatar,
      avatarBase64: avatar ? avatar.toString('base64') : null,
    }
  }

  function deleteCard(id) {
    if (!readCard(id)) throw missing('character card')
    removePath(cardDir(id))
    pushLog(`${stamp()} delete card ${id}`)
    // A deleted card must not linger as a dangling binding (the session header
    // chip then showed a bare id).
    const cleared = clearBindings(['cardId'])
    mirrorLibrary()
    return { id, deleted: true, bindingsCleared: cleared }
  }

  /**
   * Drop the given keys from every session binding that carries them (a deleted
   * card/group/world must not linger as a dangling reference: the session header
   * chip then showed a bare id and the hook silently degraded).
   */
  function clearBindings(keys) {
    const all = readBindings()
    let n = 0
    for (const [sessionId, raw] of Object.entries(all || {})) {
      const b = plain(raw)
      if (!keys.some((k) => b[k] !== undefined)) continue
      const next = { ...b }
      for (const k of keys) delete next[k]
      all[sessionId] = next
      n += 1
    }
    if (n > 0) writeBindings(all)
    return n
  }

  // ── worlds ────────────────────────────────────────────────────────────────

  function worldFile(id) {
    return at('worlds', `${id}.json`)
  }

  function readWorld(id) {
    if (!isSafeId(id)) return null
    const value = loadJson(worldFile(id), null, `worlds/${id}.json`)
    if (!value) return null
    try {
      return normalizeBook(value)
    } catch (e) {
      warn(`worlds/${id}: rejected (${e instanceof Error ? e.message : e})`)
      return null
    }
  }

  function listWorlds() {
    return listFileIds(at('worlds'))
      .map((id) => {
        const book = readWorld(id)
        if (!book) return null
        return { id, name: str(book.name, id), description: str(book.description), entryCount: book.entries.length }
      })
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  function writeWorld(id, book) {
    writeJson(worldFile(id), book)
    pushLog(`${stamp()} save world ${id} (${str(book.name, id)}, ${book.entries.length} entries)`)
    mirrorLibrary()
    return { id, name: str(book.name, id) }
  }

  function bookFromInput(input) {
    if (Array.isArray(input)) return normalizeBook({ entries: input })
    const o = plain(input)
    if (plain(o.character_book).entries !== undefined) return normalizeBook(o.character_book)
    return normalizeBook(o)
  }

  function saveWorld(args = {}) {
    const book = bookFromInput(args.book ?? args.world ?? {})
    if (str(args.name).trim()) book.name = str(args.name)
    const id = str(args.id) ? assertId(args.id) : uniqueWorldId(slug(book.name, 'world'))
    return writeWorld(id, book)
  }

  function getWorld(id) {
    const book = readWorld(assertId(id))
    if (!book) throw missing('world book')
    return { id, book }
  }

  function deleteWorld(id) {
    if (!readWorld(id)) throw missing('world book')
    removePath(worldFile(id))
    pushLog(`${stamp()} delete world ${id}`)
    // worldIds is a list: rewrite each binding without the deleted id.
    const all = readBindings()
    let n = 0
    for (const [sessionId, raw] of Object.entries(all || {})) {
      const b = plain(raw)
      const ids = Array.isArray(b.worldIds) ? b.worldIds : []
      if (!ids.includes(id)) continue
      all[sessionId] = { ...b, worldIds: ids.filter((x) => x !== id) }
      n += 1
    }
    if (n > 0) writeBindings(all)
    mirrorLibrary()
    return { id, deleted: true }
  }

  // ── presets ───────────────────────────────────────────────────────────────

  function presetFile(id) {
    return at('presets', `${id}.json`)
  }

  function readPreset(id) {
    if (!isSafeId(id)) return null
    const value = loadJson(presetFile(id), null, `presets/${id}.json`)
    if (!value) return id === DEFAULT_PRESET_ID ? defaultPreset() : null
    try {
      return normalizePreset(value)
    } catch (e) {
      warn(`presets/${id}: rejected (${e instanceof Error ? e.message : e})`)
      return null
    }
  }

  function listPresets() {
    ensureStore()
    return listFileIds(at('presets'))
      .map((id) => {
        const preset = readPreset(id)
        return preset ? { id, name: str(preset.name, id), blockCount: Object.keys(preset.blocks || {}).length } : null
      })
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  function savePreset(args = {}) {
    const preset = normalizePreset(args.preset ?? {})
    if (str(args.name).trim()) preset.name = str(args.name)
    const id = str(args.id) ? assertId(args.id) : uniquePresetId(slug(preset.name, 'preset'))
    writeJson(presetFile(id), preset)
    pushLog(`${stamp()} save preset ${id} (${str(preset.name, id)})`)
    mirrorLibrary()
    return { id, name: str(preset.name, id) }
  }

  function getPreset(id) {
    const preset = readPreset(assertId(id))
    if (!preset) throw missing('preset')
    return { id, preset }
  }

  function deletePreset(id) {
    if (!readPreset(id) && !existsSyncSafe(presetFile(id))) throw missing('preset')
    removePath(presetFile(id))
    pushLog(`${stamp()} delete preset ${id}`)
    mirrorLibrary()
    return { id, deleted: true }
  }

  // ── groups ────────────────────────────────────────────────────────────────

  function groupFile(id) {
    return at('groups', `${id}.json`)
  }

  function normalizeGroup(raw, id) {
    const r = plain(raw)
    return {
      ...r,
      id,
      name: str(r.name, id),
      members: uniqStrings(r.members),
      allowSelfResponses: r.allowSelfResponses === true,
      // ST's default is natural (mentions + talkativeness); `list` made a group
      // look broken because every turn picked member #1.
      orderMode: GROUP_ORDER_MODES.includes(r.orderMode) ? r.orderMode : 'natural',
    }
  }

  function readGroup(id) {
    if (!isSafeId(id)) return null
    const value = loadJson(groupFile(id), null, `groups/${id}.json`)
    if (!value) return null
    return normalizeGroup(value, id)
  }

  function listGroups() {
    return listFileIds(at('groups'))
      .map((id) => {
        const group = readGroup(id)
        return group ? { id, name: group.name, members: group.members } : null
      })
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  function assertMembersExist(members) {
    const bad = members.filter((m) => !readCard(m))
    if (bad.length) throw new Error(`group members not found: ${bad.join(', ')}`)
  }

  function writeGroup(id, group) {
    assertMembersExist(group.members)
    writeJson(groupFile(id), group)
    pushLog(`${stamp()} save group ${id} (${group.name}, ${group.members.length} members)`)
    mirrorLibrary()
    return { id, name: group.name, members: group.members }
  }

  function saveGroup(args = {}) {
    const id = str(args.id) ? assertId(args.id) : null
    const patch = plain(args.group)
    const existing = id ? readGroup(id) : null
    const merged = existing ? deepMerge(existing, patch) : patch
    if (str(args.name).trim()) merged.name = str(args.name)
    const target = id ?? uniqueGroupId(slug(merged.name, 'group'))
    return writeGroup(target, normalizeGroup(merged, target))
  }

  function getGroup(id) {
    const group = readGroup(assertId(id))
    if (!group) throw missing('group')
    return { id, group }
  }

  function deleteGroup(id) {
    if (!readGroup(id)) throw missing('group')
    removePath(groupFile(id))
    pushLog(`${stamp()} delete group ${id}`)
    clearBindings(['groupId'])
    mirrorLibrary()
    return { id, deleted: true }
  }

  // ── persona / bindings ────────────────────────────────────────────────────

  function readPersona() {
    const value = loadJson(at('personas.json'), { name: '', description: '' }, 'personas.json')
    return { name: str(value.name), description: str(value.description) }
  }

  function savePersona(args = {}) {
    const p = plain(args.persona)
    const persona = { name: str(p.name), description: str(p.description) }
    writeJson(at('personas.json'), persona)
    pushLog(`${stamp()} save persona (${persona.name || 'unnamed'})`)
    mirrorLibrary()
    return persona
  }

  function readBindings() {
    return plain(loadJson(at('bindings.json'), {}, 'bindings.json'))
  }

  // Compatibility projection consumed by tavern/pi-extension.js, which runs
  // inside pi (the sandbox worker too) and cannot call pack services — so it
  // reads bindings from disk and looks for `personaText` / `genType` at the top
  // level. This layer keeps them in personaDescription / overrides; mirror them
  // back on write so both halves agree. Pure projection: readBindings() and the
  // UI still see only the canonical keys (unknown keys are ignored there).
  function compatBinding(canonical) {
    const out = { ...canonical }
    if (typeof canonical.personaDescription === 'string' && canonical.personaDescription) {
      out.personaText = canonical.personaDescription
    } else {
      const global = readPersona()
      if (global.description || global.name) out.personaText = global.description
    }
    const genType = isPlain(canonical.overrides) ? str(canonical.overrides.genType) : ''
    if (genType) out.genType = genType
    return out
  }

  function writeBindings(map) {
    const projected = {}
    for (const [sid, entry] of Object.entries(plain(map))) projected[sid] = compatBinding(entry)
    writeJson(at('bindings.json'), projected)
    pushLog(`${stamp()} save bindings (${Object.keys(projected).length} sessions)`)
  }

  function normalizeBinding(raw) {
    const r = plain(raw)
    const out = {}
    if (str(r.cardId)) out.cardId = str(r.cardId)
    if (str(r.groupId)) out.groupId = str(r.groupId)
    if (typeof r.personaName === 'string') out.personaName = r.personaName
    if (typeof r.personaDescription === 'string') out.personaDescription = r.personaDescription
    if (str(r.presetId)) out.presetId = str(r.presetId)
    if (Array.isArray(r.worldIds)) out.worldIds = uniqStrings(r.worldIds)
    if (isPlain(r.overrides) && Object.keys(r.overrides).length) out.overrides = r.overrides
    return out
  }

  function bindingFor(sessionId) {
    if (!sessionId) return null
    return normalizeBinding(readBindings()[sessionId])
  }

  function updateBinding(sessionId, mutate) {
    assertString(sessionId, 'sessionId', { max: 200 })
    const map = readBindings()
    const next = mutate(normalizeBinding(map[sessionId]))
    if (next && Object.keys(next).length) map[sessionId] = normalizeBinding(next)
    else delete map[sessionId]
    writeBindings(map)
    return map[sessionId] ?? null
  }

  function bind(args = {}) {
    const sessionId = assertString(args.sessionId, 'sessionId', { max: 200 })
    const cardId = str(args.cardId).trim() ? assertId(args.cardId, 'cardId') : undefined
    const groupId = str(args.groupId).trim() ? assertId(args.groupId, 'groupId') : undefined
    if (cardId && groupId) throw new Error('bind: pass either cardId or groupId, not both')
    if (cardId && !readCard(cardId)) throw missing('character card')
    if (groupId && !readGroup(groupId)) throw missing('group')
    if (args.presetId !== undefined && args.presetId !== null && !readPreset(args.presetId)) throw missing('preset')
    return updateBinding(sessionId, (current) => {
      const next = { ...current }
      if (cardId) {
        next.cardId = cardId
        delete next.groupId
      }
      if (groupId) {
        next.groupId = groupId
        delete next.cardId
      }
      if (typeof args.personaName === 'string') next.personaName = args.personaName
      if (typeof args.personaDescription === 'string') next.personaDescription = args.personaDescription
      if (str(args.presetId)) next.presetId = args.presetId
      if (Array.isArray(args.worldIds)) next.worldIds = uniqStrings(args.worldIds)
      if (isPlain(args.overrides)) next.overrides = deepMerge(current.overrides || {}, args.overrides)
      return next
    })
  }

  function unbind(args = {}) {
    const sessionId = assertString(args.sessionId, 'sessionId', { max: 200 })
    const clear = args.clear === 'all'
    const cardId = str(args.cardId)
    const groupId = str(args.groupId)
    const presetId = str(args.presetId)
    return updateBinding(sessionId, (current) => {
      if (clear || (!cardId && !groupId && !presetId)) return {}
      const next = { ...current }
      if (cardId && next.cardId === cardId) delete next.cardId
      if (groupId && next.groupId === groupId) delete next.groupId
      if (presetId && next.presetId === presetId) delete next.presetId
      return next
    })
  }

  // ── assembly input ────────────────────────────────────────────────────────

  function buildAssembleInput(sessionId, genTypeFallback = 'normal') {
    const binding = bindingFor(sessionId) || {}
    const persona = {
      name: str(binding.personaName ?? readPersona().name),
      description: str(binding.personaDescription ?? readPersona().description),
    }

    const cards = []
    let activeCardId = null
    if (binding.groupId) {
      const group = readGroup(binding.groupId)
      for (const id of group ? group.members : []) {
        const rec = readCard(id)
        if (!rec) continue
        cards.push({ ...rec.envelope, id })
        if (!activeCardId) activeCardId = id
      }
    } else if (binding.cardId) {
      const rec = readCard(binding.cardId)
      if (rec) {
        cards.push({ ...rec.envelope, id: rec.id })
        activeCardId = rec.id
      }
    }

    const worlds = []
    for (const id of binding.worldIds || []) {
      const book = readWorld(id)
      if (book) worlds.push({ kind: 'chat', book })
    }
    for (const card of cards) {
      if (isPlain(card.data.character_book) && Object.keys(card.data.character_book).length) {
        worlds.push({ kind: 'character', book: card.data.character_book })
      }
    }

    const preset = binding.presetId ? readPreset(binding.presetId) : null
    const overrides = plain(binding.overrides)

    return {
      cards,
      activeCardId,
      group: binding.groupId ? readGroup(binding.groupId) : null,
      persona: persona.name || persona.description ? persona : null,
      preset: preset || defaultPreset(),
      worlds,
      history: readRecentHistory(getDataRoot(), sessionId, 20),
      genType: typeof overrides.genType === 'string' ? overrides.genType : genTypeFallback,
      greeting: typeof overrides.greeting === 'string' ? overrides.greeting : '',
      vars: plain(overrides.vars),
      rng: Math.random,
    }
  }

  function status() {
    ensureStore()
    const cards = listCards()
    const worlds = listWorlds()
    const groups = listGroups()
    const presets = listPresets()
    return {
      counts: { cards: cards.length, worlds: worlds.length, groups: groups.length, presets: presets.length },
      cards,
      worlds,
      groups,
      presets,
      personas: [readPersona()],
      bindings: readBindings(),
    }
  }

  return {
    ensureStore,
    listCards,
    readCard,
    cardMeta,
    saveCard,
    getCard,
    deleteCard,
    uniqueCardId,
  uniqueWorldId,
  uniqueGroupId,
  uniquePresetId,
    writeCardRecord,
    listWorlds,
    readWorld,
    saveWorld,
    getWorld,
    deleteWorld,
    bookFromInput,
    listPresets,
    readPreset,
    savePreset,
    getPreset,
    deletePreset,
    listGroups,
    readGroup,
    saveGroup,
    getGroup,
    deleteGroup,
    readPersona,
    savePersona,
    readBindings,
    normalizeBinding,
    bindingFor,
    updateBinding,
    bind,
    unbind,
    buildAssembleInput,
    status,
    bookToStJson,
    cardsDir: () => at('characters'),
    worldsDir: () => at('worlds'),
    presetsDir: () => at('presets'),
    groupsDir: () => at('groups'),
  }
}
