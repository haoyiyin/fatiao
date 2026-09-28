// tavern/store.js — tavern pack shared layer: filesystem layout, atomic IO,
// tolerant reads, the in-memory assembly log ring, small coercion helpers and
// the path jail. Pure ESM, node builtins only, no top-level await, no deps.
//
// Layout (all under dataDir = <dataRoot>/agent/plugins/tavern/data):
//   characters/<id>/card.json        normalized V2/V3 envelope {spec,spec_version,data}
//   characters/<id>/avatar.png       avatar bytes (when the card has one)
//   characters/<id>/original.<ext>   the file a card was imported from
//   worlds/<id>.json                 normalized book (ST-shaped on export)
//   presets/<id>.json                normalized preset
//   groups/<id>.json                 { id, name, members, allowSelfResponses, ... }
//   bindings.json                    { <sessionId>: binding }
//   personas.json                    { name, description }
//   settings.json                    pack settings (reserved)
//
// Every read tolerates a missing or corrupt file (returns the fallback and
// flags `bad`); every write is atomic (tmp file + rename on the same volume).

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  readdirSync,
  statSync,
} from 'node:fs'
import { join, resolve, sep, dirname } from 'node:path'

export const DATA_SUBDIRS = ['characters', 'worlds', 'presets', 'groups']

const LOG_LIMIT = 50
const logRing = []

// ── diagnostics ─────────────────────────────────────────────────────────────

export function warn(line) {
  console.warn(`[tavern] ${line}`)
}

/** Push a one-line diagnostic into the in-memory ring (never written to disk). */
export function pushLog(line) {
  logRing.push(String(line))
  if (logRing.length > LOG_LIMIT) logRing.splice(0, logRing.length - LOG_LIMIT)
}

/** Snapshot of the ring, oldest first. */
export function listLogs() {
  return logRing.slice()
}

export function stamp() {
  return new Date().toISOString()
}

// ── small coercion helpers ──────────────────────────────────────────────────

export function plain(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

/** True when `v` is a non-null, non-array object (unlike plain(), a real test). */
export function isPlain(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

export function str(v, d = '') {
  return typeof v === 'string' ? v : v === undefined || v === null ? d : String(v)
}

export function deepMerge(base, patch) {
  if (patch === undefined || patch === null) return isPlain(base) ? { ...base } : base
  if (Array.isArray(patch)) return patch.slice()
  if (!isPlain(patch)) return patch
  const out = { ...plain(base) }
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isPlain(v) && isPlain(out[k]) ? deepMerge(out[k], v) : Array.isArray(v) ? v.slice() : v
  }
  return out
}

export function uniqStrings(list) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    const s = str(item).trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

export function jsonArg(text, label) {
  if (text === undefined || text === null || text === '') return null
  if (typeof text === 'object') return text
  try {
    return JSON.parse(String(text).replace(/^\uFEFF/, ''))
  } catch (e) {
    throw new Error(`${label}: not valid JSON (${e instanceof Error ? e.message : e})`)
  }
}

export function decodeBase64(text, label) {
  const cleaned = str(text).replace(/^data:[^;]+;base64,/, '').trim()
  if (!cleaned) throw new Error(`${label}: empty base64`)
  const buf = Buffer.from(cleaned, 'base64')
  if (!buf.length) throw new Error(`${label}: could not decode base64`)
  return buf
}

export function assertString(v, label, { min = 1, max = 100000 } = {}) {
  if (typeof v !== 'string' || v.length < min || v.length > max) {
    throw new Error(`${label}: must be a string of ${min}..${max} characters`)
  }
  return v
}

/** Numeric limit with a default and a hard cap (1..500). */
export function limitOf(v, d = 100) {
  const n = Number.isFinite(v) ? Math.trunc(v) : d
  return Math.max(1, Math.min(500, n))
}

// ── ids ─────────────────────────────────────────────────────────────────────

const ID_TOKEN = /^[A-Za-z0-9._-]+$/

/** A path-safe id token: no separators, no '..', not empty. */
export function isSafeId(id) {
  return typeof id === 'string' && id !== '' && id !== '.' && id !== '..' && ID_TOKEN.test(id) && !id.includes('..')
}

export function assertId(id, label = 'id') {
  if (!isSafeId(id)) throw new Error(`${label}: required and must be a safe id`)
  return id
}

/** Lowercase ASCII slug of a display name, usable as an id base. */
export function slug(name, fallback = 'item') {
  const s = str(name)
    .normalize('NFKD')
    .replace(/[^\x00-\x7f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return s.slice(0, 48) || fallback
}

/** A unique, path-safe id (timestamp + random suffix), used when no name fits. */
export function uniqueId(prefix) {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}-${Date.now().toString(36)}-${rand}`
}

function safeExt(name) {
  const ext = str(name).toLowerCase().match(/\.([a-z0-9]{1,8})$/)
  return ext ? ext[1] : 'bin'
}

// ── tolerant reads ──────────────────────────────────────────────────────────

/** Read a UTF-8 text file. Missing / unreadable -> null. */
export function readText(file) {
  try {
    if (!existsSync(file)) return null
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * Parse a JSON file defensively.
 * @returns {{value:any, bad:boolean}} `bad` is true when the file exists but the
 *   content is not parseable JSON (the caller logs a warning; we never throw).
 */
export function readJson(file, fallback) {
  const text = readText(file)
  if (text === null) return { value: fallback, bad: false }
  try {
    return { value: JSON.parse(text.replace(/^\uFEFF/, '')), bad: false }
  } catch {
    return { value: fallback, bad: true }
  }
}

/** Read raw bytes. Missing / unreadable -> null. */
export function readBytes(file) {
  try {
    if (!existsSync(file)) return null
    return readFileSync(file)
  } catch {
    return null
  }
}

// ── atomic writes ───────────────────────────────────────────────────────────

let tmpSeq = 0

/** Write bytes/text to a tmp sibling then rename over the target. */
export function writeAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${(tmpSeq += 1).toString(36)}`
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}

/** Write a value as 2-space-indented JSON (utf8, no BOM), atomically. */
export function writeJson(file, value) {
  writeAtomic(file, JSON.stringify(value, null, 2))
}

/** Remove a file or directory tree. Never throws. */
export function removePath(target) {
  try {
    rmSync(target, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

/** List directory entry names. Missing / unreadable -> []. */
export function listNames(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** True when `name` is an immediate subdirectory of `dir`. */
export function isDir(dir, name) {
  try {
    return statSync(join(dir, name)).isDirectory()
  } catch {
    return false
  }
}

/** mtimeMs of a path, or 0 when it cannot be read. */
export function mtime(file) {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}

// ── layout ──────────────────────────────────────────────────────────────────

/** Create the data directory tree. Idempotent. */
export function ensureDirs(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  for (const d of DATA_SUBDIRS) mkdirSync(join(dataDir, d), { recursive: true })
}

/** Original-file extension preservation (`original.<ext>`). */
export function originalNameFor(name) {
  return `original.${safeExt(name)}`
}

// ── path jail ───────────────────────────────────────────────────────────────

/** True when `target` resolves to `root` itself or a descendant of it. */
export function isWithin(root, target) {
  const r = resolve(root)
  const t = resolve(target)
  return t === r || t.startsWith(r + sep)
}

/** True when `target` resolves under at least one of `roots`. */
export function isWithinAny(roots, target) {
  return roots.some((root) => root && isWithin(root, target))
}

// ── recent chat history (best effort) ───────────────────────────────────────

function newestJsonl(dir) {
  let best = null
  for (const name of listNames(dir)) {
    if (!name.endsWith('.jsonl')) continue
    const p = join(dir, name)
    const m = mtime(p)
    if (!best || m > best.m) best = { p, m }
  }
  return best ? best.p : null
}

function messageText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && part.type === 'text' && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
  }
  return ''
}

function parseJsonlMessages(file, limit) {
  const text = readText(file)
  if (text === null) return []
  const out = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      continue
    }
    const msg =
      obj && typeof obj === 'object' && obj.type === 'message' && obj.message && typeof obj.message === 'object'
        ? obj.message
        : obj
    if (!msg || typeof msg !== 'object') continue
    const role = msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : null
    if (!role) continue
    const content = messageText(msg.content)
    if (!content.trim()) continue
    const name = typeof msg.name === 'string' && msg.name ? msg.name : undefined
    out.push(name ? { role, name, content } : { role, content })
  }
  return out.slice(-limit)
}

/**
 * Best-effort read of the last `limit` chat messages for a session, for the
 * assembly preview. Returns [] when the transcript cannot be located (the
 * preview still works, just without history).
 *
 * Session folders are named by date, not by id, so the id is resolved through
 * <dataRoot>/sessions/index.json first (mirrors the host's session store).
 */
export function readRecentHistory(dataRoot, sessionId, limit = 20) {
  if (!dataRoot || !sessionId) return []
  const sessionsRoot = join(dataRoot, 'sessions')
  if (!existsSync(sessionsRoot)) return []
  const dir = sessionDirForId(sessionsRoot, sessionId)
  if (!dir) return []
  const jsonl = newestJsonl(join(dir, 'pi-sessions'))
  return jsonl ? parseJsonlMessages(jsonl, limit) : []
}

// Resolve one session's folder from the index. `relativeDir` is under the
// sessions root; a legacy project-bound entry may carry an absolute path there.
function sessionDirForId(sessionsRoot, sessionId) {
  const idx = readJson(join(sessionsRoot, 'index.json'), null).value
  const items = idx && Array.isArray(idx.items) ? idx.items : []
  const entry = items.find((it) => it && it.sessionId === sessionId)
  if (!entry || typeof entry.relativeDir !== 'string' || !entry.relativeDir) return null
  const rel = entry.relativeDir
  const abs = /^[A-Za-z]:[\\/]|^[\\/]/.test(rel) ? rel : join(sessionsRoot, ...rel.split(/[\\/]+/).filter(Boolean))
  return existsSync(abs) ? abs : null
}
