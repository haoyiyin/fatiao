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

function memoryDir(dataRoot) {
  return resolve(join(dataRoot, 'pi', 'pi-hermes-memory'))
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
  return resolve(join(dataRoot, 'pi', 'pi-hermes-memory'))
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

function _addMemoryEntry(dataRoot, target, content, opts) {
  const body = content.trim()
  const dir = _memoryDir(dataRoot)
  fs.mkdirSync(dir, { recursive: true })
  const file = _resolveTargetFile(dataRoot, target)
  let entry = body
  if (opts?.metadata?.created) {
    entry = body + ' <!-- created=' + opts.metadata.created + ' -->'
  }
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd() : ''
  const newRaw = existing ? existing + ENTRY_DELIMITER + entry : entry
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
  return { added: true, entry }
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
chk(r1.added === true, 'add 1')
chk(r1.entry.includes('test entry alpha'), 'entry content preserved')
chk(r1.entry.includes('<!-- created='), 'metadata comment present')

const r2 = _addMemoryEntry(tmp, 'memory', 'test entry beta')
chk(r2.added === true, 'add 2 (no metadata)')

const r3 = _addMemoryEntry(tmp, 'user', 'user prefers dark mode')
chk(r3.added === true, 'add 3 (user target)')

// Check files
const memFile = _resolveTargetFile(tmp, 'memory')
const userFile = _resolveTargetFile(tmp, 'user')
chk(fs.existsSync(memFile), 'MEMORY.md exists')
chk(fs.existsSync(userFile), 'USER.md exists')

// 2. list
const list = _listMemoryEntries(tmp)
chk(list.entries.length === 3, 'list: 3 entries')
chk(list.counts.memory === 2, 'list: 2 memory')
chk(list.counts.user === 1, 'list: 1 user')
chk(list.counts.failure === 0, 'list: 0 failure')

// 3. remove by exact content
const rem = _removeMemoryEntry(tmp, 'memory', r2.entry)
chk(rem.removed === true, 'remove beta')

const list2 = _listMemoryEntries(tmp)
chk(list2.entries.length === 2, 'list after remove: 2 entries')
chk(list2.counts.memory === 1, 'list after remove: 1 memory')

// 4. replace
const repl = _replaceMemoryEntry(tmp, 'memory', r1.entry, 'replaced content')
chk(repl.replaced === true, 'replace alpha')

const list3 = _listMemoryEntries(tmp)
chk(list3.entries.length === 2, 'list after replace: 2 entries')

const memEntry = list3.entries.find(e => e.target === 'memory')
chk(memEntry?.content.includes('replaced content'), 'replaced content found')
chk(memEntry?.content.includes('<!-- created='), 'metadata comment preserved after replace')

// 5. Parse entries from raw file
const rawFile = fs.readFileSync(memFile, 'utf8')
const parsed = _parseEntries(rawFile)
chk(parsed.length === 1, 'raw file has 1 entry after remove+replace')
chk(_stripMetadata(parsed[0]) === 'replaced content', 'entry stripped correctly')

// Cleanup
rmSync(tmp, { recursive: true, force: true })

console.log('\n' + pass + '/' + (pass + fail) + ' passed')
if (fail > 0) process.exit(1)
console.log('ALL SMOKE TESTS PASSED')
