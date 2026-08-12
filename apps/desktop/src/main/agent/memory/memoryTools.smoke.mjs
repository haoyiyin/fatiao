#!/usr/bin/env node
/**
 * Standalone smoke test for memoryStore add/list/remove/replace.
 * Run: node apps/desktop/src/main/agent/memory/memoryTools.smoke.mjs
 */

import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'

// ── Inlined memoryStore logic (can't import .ts in .mjs) ───────────
const ENTRY_DELIMITER = '\n§\n'
const TARGET_FILE = { user: 'USER.md', memory: 'MEMORY.md', failure: 'failures.md' }
const DEFAULT_MEMORY_CHAR_LIMIT = 5000
const DEFAULT_USER_CHAR_LIMIT = 5000

function memoryDir(dataRoot) {
  return resolve(join(dataRoot, 'agent', 'memory'))
}

function assertInside(absPath, root) {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) return abs
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Path escape')
  return abs
}

function resolveTargetFile(dataRoot, target) {
  const dir = memoryDir(dataRoot)
  const name = TARGET_FILE[target]
  if (!name) throw new Error('Invalid target')
  return assertInside(resolve(dir, name), dir)
}

import fs from 'node:fs'

function _memoryDir(dataRoot) {
  return resolve(join(dataRoot, 'agent', 'memory'))
}
function _resolveTargetFile(dataRoot, target) {
  const dir = _memoryDir(dataRoot)
  const name = TARGET_FILE[target]
  if (!name) throw new Error('Invalid target')
  return assertInside(resolve(dir, name), dir)
}
function _parseEntries(raw) {
  if (!raw || !raw.trim()) return []
  return raw.split(ENTRY_DELIMITER).map(e => e.trim()).filter(Boolean)
}
function _stripMetadata(text) {
  return text.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()
}

function _charLimitFor(target) {
  if (target === 'failure') return DEFAULT_MEMORY_CHAR_LIMIT * 2
  if (target === 'user') return DEFAULT_USER_CHAR_LIMIT
  return DEFAULT_MEMORY_CHAR_LIMIT
}

function _addMemoryEntry(dataRoot, target, content, opts) {
  const body = content.trim()
  if (!body) return { ok: false, reason: 'empty', message: 'Content cannot be empty.' }

  const dir = _memoryDir(dataRoot)
  fs.mkdirSync(dir, { recursive: true })
  const file = _resolveTargetFile(dataRoot, target)

  let entry = body
  if (opts?.metadata?.created) {
    entry = body + ' <!-- created=' + opts.metadata.created + ' -->'
  }

  // dedup: stripMetadata on existing
  const existingRaw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd() : ''
  const existingEntries = _parseEntries(existingRaw)
  const existingStripped = new Set(existingEntries.map(e => _stripMetadata(e)))
  if (existingStripped.has(body)) {
    return { ok: true, added: false, reason: 'duplicate', message: 'Entry already exists (no duplicate added).' }
  }

  const limit = _charLimitFor(target)
  const newTotal = [...existingEntries, entry].join(ENTRY_DELIMITER).length
  if (newTotal > limit) {
    const strategy = opts?.overflow ?? 'auto-consolidate'

    if (strategy === 'fifo-evict') {
      if (entry.length > limit) {
        return { ok: false, reason: 'over_limit', message: `Entry alone (${entry.length} chars) exceeds limit.`, needsConsolidate: true }
      }
      const remaining = [...existingEntries]
      while ([...remaining, entry].join(ENTRY_DELIMITER).length > limit && remaining.length > 0) {
        remaining.shift()
      }
      remaining.push(entry)
      const contentOut = remaining.join(ENTRY_DELIMITER)
      const tmp2 = join(resolve(file, '..'), '.' + TARGET_FILE[target] + '.tmp-' + Math.random().toString(36).slice(2))
      try {
        fs.writeFileSync(tmp2, contentOut, 'utf8')
        try { fs.renameSync(tmp2, file) } catch { try { fs.unlinkSync(file) } catch {}; fs.renameSync(tmp2, file) }
      } finally { try { fs.unlinkSync(tmp2) } catch {} }
      return { ok: true, added: true, entry }
    }

    return {
      ok: false,
      reason: 'over_limit',
      message: `Memory at ${existingEntries.join(ENTRY_DELIMITER).length}/${limit} chars. Adding this entry (${body.length} chars) would exceed the limit.`,
      needsConsolidate: strategy === 'auto-consolidate' ? true : undefined,
    }
  }

  const newRaw = existingRaw ? existingRaw + ENTRY_DELIMITER + entry : entry
  const tmp2 = join(resolve(file, '..'), '.' + TARGET_FILE[target] + '.tmp-' + Math.random().toString(36).slice(2))
  try {
    fs.writeFileSync(tmp2, newRaw, 'utf8')
    try { fs.renameSync(tmp2, file) } catch {
      try { fs.unlinkSync(file) } catch {}
      fs.renameSync(tmp2, file)
    }
  } finally {
    try { fs.unlinkSync(tmp2) } catch {}
  }
  return { ok: true, added: true, entry }
}

function _listMemoryEntries(dataRoot) {
  const targets = ['user', 'memory', 'failure']
  const entries = []
  const counts = { user: 0, memory: 0, failure: 0 }
  for (const target of targets) {
    try {
      const f = _resolveTargetFile(dataRoot, target)
      if (!fs.existsSync(f)) continue
      const raw = fs.readFileSync(f, 'utf8')
      const list = _parseEntries(raw)
      counts[target] = list.length
      for (const e of list) {
        entries.push({ target, content: e, preview: e.slice(0, 200) })
      }
    } catch (err) {
      if (err instanceof Error && (err.message === 'Path escape' || err.message === 'Invalid target')) throw err
      throw new Error('Failed to read memory')
    }
  }
  return { entries, counts }
}

function _removeMemoryEntry(dataRoot, target, content) {
  const file = _resolveTargetFile(dataRoot, target)
  if (!fs.existsSync(file)) throw new Error('Memory entry not found')
  const raw = fs.readFileSync(file, 'utf8')
  const entries = _parseEntries(raw)
  const idx = entries.indexOf(content)
  if (idx === -1) throw new Error('Memory entry not found')
  const remaining = entries.filter((_, i) => i !== idx)
  const contentOut = remaining.length ? remaining.join(ENTRY_DELIMITER) : ''
  const tmp2 = join(resolve(file, '..'), '.' + TARGET_FILE[target] + '.tmp-' + Math.random().toString(36).slice(2))
  try {
    fs.writeFileSync(tmp2, contentOut, 'utf8')
    try { fs.renameSync(tmp2, file) } catch {
      try { fs.unlinkSync(file) } catch {}
      fs.renameSync(tmp2, file)
    }
  } finally {
    try { fs.unlinkSync(tmp2) } catch {}
  }
  return { removed: true }
}

function _replaceMemoryEntry(dataRoot, target, content, newText) {
  const body = (newText ?? '').trim()
  const file = _resolveTargetFile(dataRoot, target)
  if (!fs.existsSync(file)) throw new Error('Memory entry not found')
  const raw = fs.readFileSync(file, 'utf8')
  const entries = _parseEntries(raw)
  const idx = entries.indexOf(content)
  if (idx === -1) throw new Error('Memory entry not found')
  const old = entries[idx]
  const metaMatch = old.match(/(\s*<!--\s*created=[\s\S]*?-->\s*)$/u)
  const meta = metaMatch ? metaMatch[1] : ''
  const next = meta ? body + meta : body
  const remaining = entries.slice()
  remaining[idx] = next
  const contentOut = remaining.join(ENTRY_DELIMITER)
  const tmp2 = join(resolve(file, '..'), '.' + TARGET_FILE[target] + '.tmp-' + Math.random().toString(36).slice(2))
  try {
    fs.writeFileSync(tmp2, contentOut, 'utf8')
    try { fs.renameSync(tmp2, file) } catch {
      try { fs.unlinkSync(file) } catch {}
      fs.renameSync(tmp2, file)
    }
  } finally {
    try { fs.unlinkSync(tmp2) } catch {}
  }
  return { replaced: true }
}

// ── Run ────────────────────────────────────────────────────────────
let pass = 0
let fail = 0
function chk(cond, label) {
  if (cond) { pass++; console.log('PASS:', label) }
  else { fail++; console.error('FAIL:', label) }
}

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-mem-smoke-'))

// 1. add
const r1 = _addMemoryEntry(tmp, 'memory', 'test entry alpha', { metadata: { created: new Date().toISOString() } })
chk(r1.ok === true && r1.added === true, 'add 1')
chk(r1.entry.includes('test entry alpha'), 'entry content preserved')
chk(r1.entry.includes('<!-- created='), 'metadata comment present')

const r2 = _addMemoryEntry(tmp, 'memory', 'test entry beta')
chk(r2.ok === true && r2.added === true, 'add 2 (no metadata)')

const r3 = _addMemoryEntry(tmp, 'user', 'user prefers dark mode')
chk(r3.ok === true && r3.added === true, 'add 3 (user target)')

// dedup: same body again
const rDup = _addMemoryEntry(tmp, 'memory', 'test entry alpha')
chk(rDup.ok === true && rDup.added === false && rDup.reason === 'duplicate', 'dedup: same body returns duplicate')
chk(rDup.message === 'Entry already exists (no duplicate added).', 'dedup: honest message')

// dedup: different metadata, same stripped body should also be duplicate
_addMemoryEntry(tmp, 'memory', 'test entry gamma', { metadata: { created: '2024-01-01T00:00:00.000Z' } })
// Now add the same body again (different created date shouldn't matter — dedup is on stripped)
const rDup2 = _addMemoryEntry(tmp, 'memory', 'test entry gamma', { metadata: { created: '2025-01-01T00:00:00.000Z' } })
chk(rDup2.ok === true && rDup2.added === false, 'dedup: same stripped body diff metadata still duplicate')

// Check files
const memFile = _resolveTargetFile(tmp, 'memory')
const userFile = _resolveTargetFile(tmp, 'user')
chk(fs.existsSync(memFile), 'MEMORY.md exists')
chk(fs.existsSync(userFile), 'USER.md exists')

// 2. list
const list = _listMemoryEntries(tmp)
chk(list.entries.length === 4, 'list: 4 entries (including gamma)')
chk(list.counts.memory === 3, 'list: 3 memory')
chk(list.counts.user === 1, 'list: 1 user')
chk(list.counts.failure === 0, 'list: 0 failure')

// 3. remove by exact content
const rem = _removeMemoryEntry(tmp, 'memory', r2.entry)
chk(rem.removed === true, 'remove beta')

const list2 = _listMemoryEntries(tmp)
chk(list2.entries.length === 3, 'list after remove: 3 entries')
chk(list2.counts.memory === 2, 'list after remove: 2 memory (alpha + gamma)')

// 4. replace
const repl = _replaceMemoryEntry(tmp, 'memory', r1.entry, 'replaced content')
chk(repl.replaced === true, 'replace alpha')

const list3 = _listMemoryEntries(tmp)
chk(list3.entries.length === 3, 'list after replace: 3 entries')

const memEntry = list3.entries.find(e => e.target === 'memory' && _stripMetadata(e.content).includes('replaced content'))
chk(memEntry?.content.includes('replaced content'), 'replaced content found')
chk(memEntry?.content.includes('<!-- created='), 'metadata comment preserved after replace')

// 5. Parse entries from raw file
const rawFile = fs.readFileSync(memFile, 'utf8')
const parsed = _parseEntries(rawFile)
chk(parsed.length === 2, 'raw file has 2 entries after remove+replace (replaced-alpha + gamma)')
chk(parsed.some(e => _stripMetadata(e) === 'replaced content'), 'replaced content found stripped')
chk(parsed.some(e => _stripMetadata(e) === 'test entry gamma'), 'gamma still present')

// 6. Char-limit: over_limit with needsConsolidate (default auto-consolidate)
// Fill memory with short entries to hit limit
const tmp2 = mkdtempSync(join(tmpdir(), 'fatiao-mem-limit-'))
// Add one large entry that fills most of the 5000 char limit
const bigEntry = 'x'.repeat(4985)
const rLimit1 = _addMemoryEntry(tmp2, 'memory', bigEntry)
chk(rLimit1.ok === true && rLimit1.added === true, 'limit: big entry added (under limit)')

// Second add goes over (4985 + 3 delimiter + 33 chars = 5021 > 5000)
const rLimit2 = _addMemoryEntry(tmp2, 'memory', 'another entry that will push over')
chk(rLimit2.ok === false, 'limit: over limit returns !ok')
chk(rLimit2.reason === 'over_limit', 'limit: reason is over_limit')
chk(rLimit2.needsConsolidate === true, 'limit: needsConsolidate is true (default auto-consolidate)')

// reject strategy: also over limit, but no needsConsolidate flag
const rLimit3 = _addMemoryEntry(tmp2, 'memory', 'yet another too long entry', { overflow: 'reject' })
chk(rLimit3.ok === false, 'limit: reject returns !ok')
chk(rLimit3.reason === 'over_limit', 'limit: reject reason is over_limit')
chk(rLimit3.needsConsolidate === undefined, 'limit: reject has no needsConsolidate')

// fifo-evict: should succeed by dropping oldest
const tmp3 = mkdtempSync(join(tmpdir(), 'fatiao-mem-fifo-'))
_addMemoryEntry(tmp3, 'memory', 'entry-a-abcdefghijklmnopqrstuvwxyz') // 34 chars
_addMemoryEntry(tmp3, 'memory', 'entry-b-abcdefghijklmnopqrstuvwxyz') // 34 chars
// Fill with a big entry to force eviction — total needed: 34+3+34+3+4900 = 4974 < 5000, still fits!
// Need more entries to force eviction. Let's use a truly big filler.
const bigEntry2 = 'y'.repeat(4960)
const rFifo = _addMemoryEntry(tmp3, 'memory', bigEntry2, { overflow: 'fifo-evict' })
chk(rFifo.ok === true && rFifo.added === true, 'fifo-evict: big entry added, oldest evicted')
// Verify entry-a and entry-b were both evicted (4960 + 3 + 34 = 4997, still fits one, but >= 2 overflows)
const fifoRaw = fs.readFileSync(_resolveTargetFile(tmp3, 'memory'), 'utf8')
const fifoEntries = _parseEntries(fifoRaw)
chk(!fifoEntries.some(e => _stripMetadata(e) === 'entry-a-abcdefghijklmnopqrstuvwxyz'), 'fifo-evict: entry-a was evicted')
chk(fifoEntries.some(e => _stripMetadata(e).startsWith('yyyyyyyy')), 'fifo-evict: big entry present')

// 7. Empty content returns error result (not throw)
const rEmpty = _addMemoryEntry(tmp3, 'memory', '   ')
chk(rEmpty.ok === false && rEmpty.reason === 'empty', 'empty: returns !ok with reason empty')

// Cleanup limit
rmSync(tmp2, { recursive: true, force: true })
rmSync(tmp3, { recursive: true, force: true })

// Cleanup main
rmSync(tmp, { recursive: true, force: true })

console.log('\n' + pass + '/' + (pass + fail) + ' passed')
if (fail > 0) process.exit(1)
console.log('ALL SMOKE TESTS PASSED')
