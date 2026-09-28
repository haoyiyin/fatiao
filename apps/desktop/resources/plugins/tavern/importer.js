// tavern/importer.js — parse/import/export resources (character cards and world
// books) and the format dispatch used by both the UI services and the agent
// tools. Pure ESM, node builtins only, no top-level await.
//
// Cards accept PNG (chara/ccv3 tEXt chunks), JSON (V1/V2/V3) and charx archives
// (handled by ./core/card.js). Worlds accept a SillyTavern uid-object book or a
// CCv2/V3 array (handled by ./core/worldbook.js). Kind detection is content
// first: a world book looks like a book, everything else is treated as a card,
// which lets PNG/charx fall through to the card parser.

import { isAbsolute, resolve } from 'node:path'

import { parseCardFile, exportCard, isPng, SPEC_V3 } from './core/card.js'
import { normalizeBook } from './core/worldbook.js'
import { writeAtomic, plain, isPlain, str, isWithinAny } from './store.js'

export const MAX_IMPORT_BYTES = 32 * 1024 * 1024

function looksLikeWorld(obj) {
  if (!isPlain(obj)) return false
  const entries = obj.entries
  if (entries !== undefined && entries !== null) {
    if (Array.isArray(entries)) return entries.length > 0 || Object.keys(obj).length <= 4
    if (typeof entries === 'object') return Object.keys(entries).length > 0
  }
  return Object.keys(plain(obj.character_book)).length > 0
}

function looksLikeCard(obj) {
  if (!isPlain(obj)) return false
  if ('spec' in obj || 'data' in obj) return true
  for (const key of ['first_mes', 'mes_example', 'alternate_greetings', 'personality', 'scenario']) {
    if (key in obj) return true
  }
  return false
}

/**
 * Content sniffing for the two import routes. A world book is only reported as
 * one when the object does NOT look like a card — a card may embed a
 * character_book, which the generic detectKind() (world-first) already handles
 * for its own callers, but the routes must not turn a book pick into a card.
 *
 * @returns {'card'|'world'|null} null = cannot tell (PNG/charx/opaque bytes)
 */
export function sniffKind(buf) {
  if (isPng(buf)) return 'card'
  let obj = null
  try {
    obj = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
  if (looksLikeCard(obj)) return 'card'
  if (looksLikeWorld(obj)) return 'world'
  return null
}

export function detectKind(buf, filename, kindHint) {
  if (kindHint === 'card' || kindHint === 'world') return kindHint
  const hint = str(filename).toLowerCase()
  if (isPng(buf) || hint.endsWith('.png') || hint.endsWith('.charx') || hint.endsWith('.zip')) return 'card'
  let obj = null
  try {
    obj = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    /* not JSON */
  }
  if (obj && looksLikeWorld(obj)) return 'world'
  if (obj && looksLikeCard(obj)) return 'card'
  return hint.includes('world') || hint.includes('lore') ? 'world' : 'card'
}

/**
 * Parse raw bytes into a resource.
 * @returns {{kind:'card',card,avatarPng,assets,source} | {kind:'world',book}}
 */
export function parseResource(buf, filename, kindHint = 'auto') {
  if (buf.length > MAX_IMPORT_BYTES) {
    const err = new Error(`file too large (${buf.length} bytes)`)
    err.code = 'E_IMPORT_TOO_LARGE'
    throw err
  }
  const kind = detectKind(buf, filename, kindHint)
  if (kind === 'card') {
    const parsed = parseCardFile(buf, filename || 'card.json')
    return {
      kind: 'card',
      card: parsed.card,
      avatarPng: parsed.avatarPng,
      assets: parsed.assets,
      source: parsed.source,
      filename: str(filename),
    }
  }
  let obj
  try {
    obj = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''))
  } catch (e) {
    throw new Error(`world: not valid JSON (${e instanceof Error ? e.message : e})`)
  }
  let book
  if (Array.isArray(obj)) book = normalizeBook({ entries: obj })
  else if (plain(plain(obj).character_book).entries !== undefined) book = normalizeBook(obj.character_book)
  else book = normalizeBook(obj)
  return { kind: 'world', book, filename: str(filename) }
}

/** Build the final buffer for one card export format. */
export function cardExportBuffer(envelope, { format = 'png', spec, avatarPng } = {}) {
  if (format === 'json') return { buffer: exportCard(envelope, { format: 'json', spec }), ext: 'json' }
  if (format === 'png') return { buffer: exportCard(envelope, { format: 'png', avatarPng, spec }), ext: 'png' }
  if (format === 'charx') {
    const clone = JSON.parse(JSON.stringify(envelope))
    // charx writes a V3 card.json; force V3 so normalize keeps `assets`.
    clone.spec = SPEC_V3
    const assets = []
    const existing = Array.isArray(clone.data.assets) ? clone.data.assets : []
    if (avatarPng && !existing.some((x) => x && x.type === 'icon')) {
      assets.push({ name: 'icon.png', data: avatarPng })
      clone.data.assets = [...existing, { type: 'icon', uri: 'icon.png', name: 'icon.png', ext: 'png' }]
    }
    return { buffer: exportCard(clone, { format: 'charx', assets }), ext: 'charx' }
  }
  throw new Error(`format: must be png|json|charx (got ${format})`)
}

/** Write bytes to outPath, jailed to the session cwd or the tavern data dir. */
export function writeJailed(outPath, buffer, { cwd, dataDir }) {
  const roots = [cwd, dataDir].filter(Boolean)
  const base = cwd || dataDir
  const target = isAbsolute(outPath) ? outPath : resolve(base, outPath)
  if (!isWithinAny(roots, target)) throw new Error('out-path escapes the workspace')
  writeAtomic(target, buffer)
  return target
}
