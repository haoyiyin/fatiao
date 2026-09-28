// tavern/library.js — the tavern store's object layer: character cards, world
// books and presets. Pure ESM, node builtins only, no top-level await. All
// persistence goes through ./store.js (atomic writes, tolerant reads); all
// shapes go through ./core/*. This module owns the normalization rules, so
// backend.js / server.js stay thin.
//
// createLibrary({ getDataDir }) closes over an accessor so the data root may be
// (re)injected by the host at any time via setDataRoot.
//
// Layout (under <dataRoot>/agent/plugins/tavern/data):
//   characters/<id>/card.json + avatar.png + original.<ext>
//   worlds/<id>.json      packs are file-per-book
//   presets/<id>.json     the built-in preset id is 'default' (created lazily)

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
  plain,
  str,
  assertId,
  originalNameFor,
} from './store.js'

import { normalizeCard, isPng } from './core/card.js'
import { normalizeBook, bookToStJson } from './core/worldbook.js'
import { normalizePreset, defaultPreset } from './core/preset.js'

const DEFAULT_PRESET_ID = 'default'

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

export function createLibrary({ getDataDir }) {
  const at = (...parts) => join(getDataDir(), ...parts)

  // ── layout ────────────────────────────────────────────────────────────────

  function ensureStore() {
    ensureDirs(getDataDir())
    const preset = at('presets', `${DEFAULT_PRESET_ID}.json`)
    if (!existsSyncSafe(preset)) writeJson(preset, defaultPreset())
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
      greetingCount:
        (str(data.first_mes).trim() !== '' ? 1 : 0) +
        (Array.isArray(data.alternate_greetings) ? data.alternate_greetings.filter((g) => str(g).trim() !== '').length : 0),
      tags: Array.isArray(data.tags) ? data.tags : [],
      updatedAt: 0,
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
    return { id, name: str(envelope.data.name, id) }
  }

  /**
   * First free `<base>[-n]` id. `slug()` strips non-ASCII, so every Chinese name
   * collapses to the same fallback (`card` / `world`) — without this the second
   * import silently OVERWROTE the first one. An explicit id still overwrites on
   * purpose.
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
  function uniquePresetId(base) {
    return freeId(base, (id) => existsSyncSafe(presetFile(id)))
  }

  function saveCard(args = {}) {
    const id = str(args.id) ? assertId(args.id) : null
    const envelope = normalizeCard(args.card === undefined ? {} : args.card)
    // Callers send the display name both inside card.data and as a top-level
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
    return { id, card: rec.envelope, name: str(rec.envelope.data.name, id), hasAvatar: rec.hasAvatar }
  }

  function avatarBytes(id) {
    const rec = readCard(assertId(id))
    if (!rec || !rec.hasAvatar) return null
    return readBytes(at('characters', id, 'avatar.png'))
  }

  function setAvatar(id, buf) {
    const rec = readCard(assertId(id))
    if (!rec) throw missing('character card')
    if (!Buffer.isBuffer(buf) || !buf.length) throw new Error('avatar: empty upload')
    if (!isPng(buf)) throw new Error('avatar: not a PNG')
    writeAtomic(at('characters', id, 'avatar.png'), buf)
    pushLog(`${stamp()} set avatar ${id} (${buf.length} bytes)`)
    return { id, bytes: buf.length }
  }

  function clearAvatar(id) {
    const rec = readCard(assertId(id))
    if (!rec) throw missing('character card')
    removePath(at('characters', id, 'avatar.png'))
    return { id, cleared: true }
  }

  function deleteCard(id) {
    if (!readCard(id)) throw missing('character card')
    removePath(cardDir(id))
    pushLog(`${stamp()} delete card ${id}`)
    return { id, deleted: true }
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
    return { id, deleted: true }
  }

  // ── import ────────────────────────────────────────────────────────────────

  /** Persist a parsed resource (see importer.parseResource) → {kind,id,name}. */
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
      const id = uniqueCardId(slug(envelope.data.name, 'card'))
      const extra = {}
      if (parsed.avatarPng) extra.avatarPng = parsed.avatarPng
      writeCardRecord(id, envelope, extra)
      return { kind: 'card', id, name: str(envelope.data.name, id) }
    }
    const book = normalizeBook(parsed.book)
    if (nameOverride) book.name = str(nameOverride)
    const id = uniqueWorldId(slug(book.name, 'world'))
    saveWorld({ id, book })
    return { kind: 'world', id, name: str(book.name, id) }
  }

  // ── stats ─────────────────────────────────────────────────────────────────

  function stats() {
    return {
      cards: listCards().length,
      worlds: listWorlds().length,
      presets: listPresets().length,
    }
  }

  return {
    ensureStore,
    listCards,
    readCard,
    cardMeta,
    saveCard,
    getCard,
    avatarBytes,
    setAvatar,
    clearAvatar,
    deleteCard,
    uniqueCardId,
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
    importParsed,
    stats,
    bookToStJson,
    cardsDir: () => at('characters'),
    worldsDir: () => at('worlds'),
    presetsDir: () => at('presets'),
  }
}
