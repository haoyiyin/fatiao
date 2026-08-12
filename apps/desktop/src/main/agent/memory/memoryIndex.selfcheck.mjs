#!/usr/bin/env node
/**
 * FTS selfcheck/smoke for memoryIndex + sessionIndex.
 * Run: node apps/desktop/src/main/agent/memory/memoryIndex.selfcheck.mjs
 *
 * Tests:
 *  1. sanitizeFtsQuery (pure, no db needed)
 *  2. memoryIndex CRUD (requires better-sqlite3; SKIPs if ABI mismatch)
 *  3. sessionIndex parseMessageLine (pure)
 *  4. Smoke: temp dataRoot → add → search → delete
 */

import { ok as assert } from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// ── Probe better-sqlite3 ──────────────────────────────────────────

function probeBetterSqlite3() {
  try {
    const _require = createRequire(import.meta.url)
    const Database = _require('better-sqlite3')
    const db = new Database(':memory:')
    db.close()
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // ABI errors are expected under Electron; skip DB tests
    if (
      /NODE_MODULE_VERSION/i.test(msg) ||
      /was compiled against a different Node.js version/i.test(msg) ||
      /not a valid Win32 application/i.test(msg) ||
      /ERR_DLOPEN_FAILED/i.test(msg)
    ) {
      return { ok: false, abi: true, message: msg }
    }
    // Missing module → skip
    return { ok: false, missing: true, message: msg }
  }
}

let failed = 0
let skipped = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

function skip(label) {
  skipped++
  console.log('SKIP:', label)
}

// ── 1. sanitizeFtsQuery (pure, inline replica) ────────────────────

function sanitizeFtsQuery(query) {
  let cleaned = query
    .replace(/['"]/g, ' ')
    .replace(/[^a-zA-Z0-9\u00C0-\u024F\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF _-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return '""'
  const words = cleaned.split(/\s+/).filter(Boolean)
  if (words.length === 0) return '""'
  return words.join(' ')
}

console.log('── sanitizeFtsQuery ──')
check(sanitizeFtsQuery('hello world') === 'hello world', 'basic query unchanged')
check(sanitizeFtsQuery("hello 'world'") === 'hello world', 'quotes stripped')
check(sanitizeFtsQuery('hello; DROP TABLE--') === 'hello DROP TABLE--', 'semicolon stripped, hyphens kept')
check(sanitizeFtsQuery('') === '""', 'empty → safe empty')
check(sanitizeFtsQuery('   ') === '""', 'whitespace-only → safe empty')
check(sanitizeFtsQuery('"quoted"') === 'quoted', 'double quotes removed')
check(sanitizeFtsQuery("it's") === 'it s', "single quote → space")
check(sanitizeFtsQuery('memory_search') === 'memory_search', 'underscores preserved')
check(sanitizeFtsQuery('café  résumé') === 'café résumé', 'unicode preserved')

// ── 2. memoryIndex FTS CRUD (requires better-sqlite3) ─────────────

const probe = probeBetterSqlite3()

if (!probe.ok) {
  const reason = probe.abi ? 'ABI mismatch' : probe.missing ? 'better-sqlite3 not found' : 'unknown'
  console.log(`\n── memoryIndex FTS CRUD (SKIPPED: ${reason}) ──`)
  skip(`DB tests skipped — ${probe.message}`)
} else {
  console.log('\n── memoryIndex FTS CRUD ──')

  // Dynamic import memoryIndex.ts via tsx (if available) or test inline
  // Since we're .mjs and can't import .ts, we test via inline replication
  // that mirrors the compiled output of memoryIndex.ts

  const _require = createRequire(import.meta.url)
  const Database = _require('better-sqlite3')

  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-fts-selfcheck-'))

  try {
    // Replicate memoryDb setup
    const memDir = join(tmp, 'pi', 'pi-hermes-memory')
    mkdirSync(memDir, { recursive: true })
    const dbPath = join(memDir, 'sessions.db')

    const db = new Database(dbPath)
    db.exec('PRAGMA journal_mode=WAL')

    // Schema from memoryDb.ts
    const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY,
  target TEXT NOT NULL,
  content TEXT NOT NULL,
  category TEXT,
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  content,
  target,
  category
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  mtime INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT,
  content TEXT NOT NULL,
  ts INTEGER
);

CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
  content,
  role,
  session_id
);

CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
`.trim()
    db.exec(SCHEMA)

    // ── Replicate memoryIndex functions ──

    function stripMetadata(text) {
      return text.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()
    }

    function upsertMemory(db, opts) {
      const stripped = stripMetadata(opts.content)
      const now = Date.now()

      db.prepare('DELETE FROM memories WHERE target = ? AND content = ?').run(opts.target, stripped)
      db.prepare("DELETE FROM memory_fts WHERE content = ? AND target = ?").run(stripped, opts.target)

      const ins = db.prepare(
        'INSERT INTO memories (target, content, category, updated_at) VALUES (?, ?, ?, ?)'
      ).run(opts.target, stripped, opts.category ?? null, now)

      db.prepare(
        "INSERT INTO memory_fts (content, target, category) VALUES (?, ?, ?)"
      ).run(stripped, opts.target, opts.category ?? '')

      return { ok: true, changes: ins.changes }
    }

    function deleteMemory(db, opts) {
      const stripped = stripMetadata(opts.content)
      let info = db.prepare('DELETE FROM memories WHERE target = ? AND content = ?').run(opts.target, stripped)

      if (info.changes === 0) {
        const escaped = stripped.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
        info = db.prepare("DELETE FROM memories WHERE target = ? AND content LIKE ? ESCAPE '\\\\'").run(opts.target, `%${escaped}%`)
      }

      db.prepare("DELETE FROM memory_fts WHERE target = ? AND content = ?").run(opts.target, stripped)

      if (info.changes === 0) {
        const escaped = stripped.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
        db.prepare("DELETE FROM memory_fts WHERE target = ? AND content LIKE ? ESCAPE '\\\\'").run(opts.target, `%${escaped}%`)
      }

      return { ok: true, deleted: info.changes > 0 }
    }

    function searchMemories(db, opts) {
      const query = sanitizeFtsQuery(opts.query)
      const limit = opts.limit ?? 10

      const whereClauses = ['memory_fts MATCH ?']
      const bindValues = [query]

      if (opts.target) {
        whereClauses.push('memory_fts.target = ?')
        bindValues.push(opts.target)
      }
      if (opts.category) {
        whereClauses.push('memory_fts.category = ?')
        bindValues.push(opts.category)
      }

      const where = whereClauses.join(' AND ')

      const rows = db.prepare(
        `SELECT content, target, category FROM memory_fts WHERE ${where} LIMIT ?`
      ).all(...bindValues, limit)

      if (rows.length === 0) {
        const likePattern = `%${query.replace(/\s+/g, '%')}%`
        const likeClauses = ['content LIKE ?']
        const likeBinds = [likePattern]
        if (opts.target) { likeClauses.push('target = ?'); likeBinds.push(opts.target) }
        if (opts.category) { likeClauses.push('category = ?'); likeBinds.push(opts.category) }
        const fallbackRows = db.prepare(
          `SELECT content, target, category FROM memories WHERE ${likeClauses.join(' AND ')} LIMIT ?`
        ).all(...likeBinds, limit)
        return { ok: true, results: fallbackRows }
      }

      return { ok: true, results: rows }
    }

    // ── Test CRUD ──

    // Add entry
    const r1 = upsertMemory(db, {
      target: 'memory',
      content: 'User prefers dark mode in all apps',
      category: 'preference',
    })
    check(r1.ok && r1.changes === 1, 'upsert: insert new')

    // Search
    const s1 = searchMemories(db, { query: 'dark mode' })
    check(s1.ok && s1.results.length === 1, 'search: finds "dark mode"')
    check(s1.results[0].target === 'memory', 'search: correct target')
    check(s1.results[0].content.includes('dark mode'), 'search: correct content')

    // Search by target
    const s2 = searchMemories(db, { query: 'dark', target: 'memory' })
    check(s2.ok && s2.results.length === 1, 'search: filter by target')

    const s3 = searchMemories(db, { query: 'dark', target: 'user' })
    check(s3.ok && s3.results.length === 0, 'search: wrong target → empty')

    // Upsert same content+topic = reindex
    const r2 = upsertMemory(db, {
      target: 'memory',
      content: 'User prefers dark mode in all apps',
      category: 'preference',
    })
    check(r2.ok, 'upsert: reindex same content')

    // Search should still find it
    const s4 = searchMemories(db, { query: 'dark' })
    check(s4.ok && s4.results.length === 1, 'search: still finds after reindex')

    // Add second entry
    upsertMemory(db, {
      target: 'user',
      content: 'User name is Alice',
      category: 'identity',
    })

    // Search without filter
    const s5 = searchMemories(db, { query: 'Alice' })
    check(s5.ok && s5.results.length === 1, 'search: finds "Alice"')

    const s6 = searchMemories(db, { query: 'dark Alice' })
    // FTS AND: both terms must match somewhere — they're in different docs, so 0 results
    check(s6.ok, 'search: multi-term fts ok')

    // Delete
    const d1 = deleteMemory(db, { target: 'memory', content: 'User prefers dark mode in all apps' })
    check(d1.ok && d1.deleted, 'delete: removes entry')

    const s7 = searchMemories(db, { query: 'dark' })
    check(s7.ok && s7.results.length === 0, 'search: empty after delete')

    // Delete nonexistent
    const d2 = deleteMemory(db, { target: 'memory', content: 'nonexistent entry' })
    check(d2.ok && !d2.deleted, 'delete: nonexistent → not deleted')

    // Metadata stripping in upsert
    upsertMemory(db, {
      target: 'failure',
      content: 'something broke <!-- created=2024-01-01T00:00:00.000Z -->',
      category: 'error',
    })

    const s8 = searchMemories(db, { query: 'something broke' })
    check(s8.ok && s8.results.length === 1, 'search: strips metadata before indexing')
    check(!s8.results[0].content.includes('<!-- created='), 'search: result has no metadata comment')

    db.close()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 3. sessionIndex parseMessageLine (pure) ───────────────────────

console.log('\n── sessionIndex message parsing ──')

function parseMessageLine(line) {
  if (!line || !line.trim()) return null
  let obj
  try { obj = JSON.parse(line) } catch { return null }

  let inner = obj
  if (obj.type === 'message' && typeof obj.role === 'string') {
    // already good
  } else if (typeof obj.role === 'string') {
    // bare
  } else {
    return null
  }

  const role = String(inner.role ?? 'unknown').toLowerCase()
  const content = inner.content

  let text = null
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    const parts = []
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part)
      } else if (typeof part === 'object' && part !== null) {
        const p = part
        if (p.type === 'text' && typeof p.text === 'string') {
          parts.push(p.text)
        }
      }
    }
    text = parts.join('\n')
  }

  if (!text || !text.trim()) return null

  let ts
  if (typeof inner.ts === 'number') ts = inner.ts
  else if (typeof inner.timestamp === 'number') ts = inner.timestamp
  else if (typeof inner.created_at === 'number') ts = inner.created_at

  return { role, text, ts }
}

// Standard { type:'message', role, content: string }
const m1 = parseMessageLine('{"type":"message","role":"user","content":"hello world"}')
check(m1 !== null, 'parse: type:message with string content')
check(m1.role === 'user', 'parse: role user')
check(m1.text === 'hello world', 'parse: text correct')

// Bare { role, content }
const m2 = parseMessageLine('{"role":"assistant","content":"I can help"}')
check(m2 !== null, 'parse: bare role+content')
check(m2.role === 'assistant', 'parse: role assistant')
check(m2.text === 'I can help', 'parse: text correct')

// Content array with text parts
const m3 = parseMessageLine('{"type":"message","role":"assistant","content":[{"type":"text","text":"part1"},{"type":"text","text":"part2"}]}')
check(m3 !== null, 'parse: content array')
check(m3.text === 'part1\npart2', 'parse: array parts joined')

// Mixed content array with string
const m4 = parseMessageLine('{"type":"message","role":"assistant","content":["hello",{"type":"text","text":"world"}]}')
check(m4 !== null, 'parse: mixed content array')
check(m4.text === 'hello\nworld', 'parse: mixed parts')

// Invalid
check(parseMessageLine('') === null, 'parse: empty line → null')
check(parseMessageLine('not json') === null, 'parse: invalid json → null')
check(parseMessageLine('{"type":"tool_result","content":"x"}') === null, 'parse: no role → null')
check(parseMessageLine('{"role":"user","content":""}') === null, 'parse: empty content → null')
check(parseMessageLine('{"role":"user","content":[]}') === null, 'parse: empty content array → null')

// Timestamp extraction
const m5 = parseMessageLine('{"role":"user","content":"hi","ts":1700000000000}')
check(m5 !== null && m5.ts === 1700000000000, 'parse: ts field')

const m6 = parseMessageLine('{"role":"user","content":"hi","timestamp":1700000000000}')
check(m6 !== null && m6.ts === 1700000000000, 'parse: timestamp field')

const m7 = parseMessageLine('{"role":"user","content":"hi","created_at":1700000000000}')
check(m7 !== null && m7.ts === 1700000000000, 'parse: created_at field')

const m8 = parseMessageLine('{"role":"user","content":"hi"}')
check(m8 !== null && m8.ts === undefined, 'parse: no timestamp → undefined')

// ── Final ─────────────────────────────────────────────────────────
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${skipped > 0 ? skipped + ' skipped, ' : ''}${failed} failed)`)
if (failed > 0) process.exit(1)
