#!/usr/bin/env node
/**
 * seedPlugins selfcheck — run:
 *   node apps/desktop/src/main/seedPlugins.selfcheck.mjs
 *
 * Exercises the REAL pack-data migration (migratePackDataForSlug /
 * migratePackDataDirs) against real temp dataRoots. The migration is the only
 * path that rescues a user's pre-ownership memory/harness data after the packs
 * took over their stores (agent/memory → agent/plugins/memory/data), so the
 * contract under test is: NO legacy data is ever deleted, and a single locked
 * child never blocks the rest.
 *
 * Scenarios (TASK A in the review):
 *   (a) old pack WITHOUT an extension entry file + legacy dir → migration is inert
 *   (b) same dir gains extension.js → migrates
 *   (b2) the LEGACY pi-extension.js name still counts as ownership → migrates
 *   (c) destination already has a same-named fresh file → legacy survives
 *       (`<name>.pre-migration`), directories merge recursively, both readable
 *   (d) a second run is a no-op (no aside proliferation, no duplicate moves)
 *   (e) a child that cannot be moved does not block the others, and the
 *       leftover is retried on the next run (crash-safe / resumable)
 * plus: boot-wide migratePackDataDirs migrates every known legacy store, and
 * unknown slugs are a no-op.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, renameSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'

// Resolve extensionless relative specifiers (seedPlugins imports './pluginsStore')
// to their TS source, exactly like the sibling selfchecks.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const HERE = dirname(fileURLToPath(import.meta.url))
const { migratePackDataForSlug, migratePackDataDirs, copyTreeFiltered } = await import(
  pathToFileURL(join(HERE, 'seedPlugins.ts')).href
)

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

const makeRoot = () => mkdtempSync(join(tmpdir(), 'fatiao-seedmig-'))

function write(rel, content) {
  const p = rel instanceof URL ? fileURLToPath(rel) : rel
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, content)
}

function read(p) {
  try {
    return readFileSync(p, 'utf-8')
  } catch {
    return null
  }
}

/** Minimal pack dir: plugin.json + backend.js, optionally an extension entry file. */
function writePack(dr, slug, { owns = false, legacyOwns = false } = {}) {
  const dir = join(dr, 'agent', 'plugins', slug)
  write(join(dir, 'plugin.json'), JSON.stringify({ id: slug, name: slug, api: 2 }, null, 2))
  write(join(dir, 'backend.js'), 'export function register() {}\n')
  // owns = the current contract; legacyOwns = the pre-rename file name (fallback).
  if (owns) write(join(dir, 'extension.js'), 'export function createExtensions() { return {} }\n')
  if (legacyOwns) write(join(dir, 'pi-extension.js'), 'export function createPiExtensions() { return {} }\n')
  return dir
}

/** Sorted rel-path → content snapshot of a tree (dirs listed with a trailing /). */
function snapshot(root) {
  const out = []
  if (!existsSync(root)) return out
  const walk = (dir, rel) => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) {
        out.push(childRel + '/')
        walk(join(dir, ent.name), childRel)
      } else {
        out.push(`${childRel}=${readFileSync(join(dir, ent.name), 'utf-8')}`)
      }
    }
  }
  walk(root, '')
  return out
}

async function main() {
  // ── (a) old pack (no extension entry file): inert ────────────────────────
  {
    const dr = makeRoot()
    try {
      const packDir = writePack(dr, 'memory', { owns: false })
      write(join(dr, 'agent', 'memory', 'MEMORY.md'), 'legacy-a')
      migratePackDataForSlug(dr, 'memory')
      check('A(a) legacy file untouched while pack has no extension entry file', read(join(dr, 'agent', 'memory', 'MEMORY.md')) === 'legacy-a')
      check('A(a) no data dir created while pack has no extension entry file', !existsSync(join(packDir, 'data')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (b) pack gains extension.js: migrates ────────────────────────────────
  {
    const dr = makeRoot()
    try {
      const packDir = writePack(dr, 'memory', { owns: false })
      write(join(dr, 'agent', 'memory', 'MEMORY.md'), 'legacy-b')
      write(join(packDir, 'extension.js'), 'export function createExtensions() { return {} }\n')
      migratePackDataForSlug(dr, 'memory')
      check('A(b) legacy file moved into the pack data dir', read(join(packDir, 'data', 'MEMORY.md')) === 'legacy-b')
      check('A(b) legacy dir husk removed when emptied', !existsSync(join(dr, 'agent', 'memory')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (b2) the LEGACY file name still counts as ownership (compat) ─────────
  {
    const dr = makeRoot()
    try {
      const packDir = writePack(dr, 'memory', { legacyOwns: true })
      write(join(dr, 'agent', 'memory', 'MEMORY.md'), 'legacy-b2')
      migratePackDataForSlug(dr, 'memory')
      check('A(b2) legacy-named pack still migrates its store', read(join(packDir, 'data', 'MEMORY.md')) === 'legacy-b2')
      check('A(b2) legacy dir husk removed when emptied', !existsSync(join(dr, 'agent', 'memory')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (c) collisions keep BOTH sides (file, nested dir, file-vs-dir) ──────
  {
    const dr = makeRoot()
    try {
      const packDir = writePack(dr, 'memory', { owns: true })
      // legacy side
      write(join(dr, 'agent', 'memory', 'MEMORY.md'), 'legacy-c')
      write(join(dr, 'agent', 'memory', 'USER.md'), 'user-c')
      write(join(dr, 'agent', 'memory', 'archive', 'old.md'), 'legacy-old')
      write(join(dr, 'agent', 'memory', 'archive', 'only-legacy.md'), 'only-legacy')
      write(join(dr, 'agent', 'memory', 'thing', 'x.txt'), 'legacy-in-dir')
      // fresh pack side (as if the new pack already wrote its own store)
      write(join(packDir, 'data', 'MEMORY.md'), 'fresh-c')
      write(join(packDir, 'data', 'archive', 'new.md'), 'fresh-archive')
      write(join(packDir, 'data', 'archive', 'old.md'), 'fresh-old')
      write(join(packDir, 'data', 'thing'), 'fresh-thing-file')

      migratePackDataForSlug(dr, 'memory')

      const data = join(packDir, 'data')
      check('A(c) destination wins on a file name collision', read(join(data, 'MEMORY.md')) === 'fresh-c')
      check('A(c) legacy file survives as <name>.pre-migration', read(join(data, 'MEMORY.md.pre-migration')) === 'legacy-c')
      check('A(c) non-colliding legacy file moves in place', read(join(data, 'USER.md')) === 'user-c')
      check('A(c) nested merge keeps destination children', read(join(data, 'archive', 'new.md')) === 'fresh-archive' && read(join(data, 'archive', 'old.md')) === 'fresh-old')
      check('A(c) nested merge keeps colliding legacy child aside', read(join(data, 'archive', 'old.md.pre-migration')) === 'legacy-old')
      check('A(c) nested merge moves non-colliding legacy child', read(join(data, 'archive', 'only-legacy.md')) === 'only-legacy')
      check('A(c) file-vs-dir collision moves the legacy dir aside', read(join(data, 'thing.pre-migration', 'x.txt')) === 'legacy-in-dir')
      check('A(c) fresh file that caused the collision is untouched', read(join(data, 'thing')) === 'fresh-thing-file')
      check('A(c) no legacy data deleted (legacy dir husk gone only when emptied)', !existsSync(join(dr, 'agent', 'memory')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (d) second run is a no-op ────────────────────────────────────────────
  {
    const dr = makeRoot()
    try {
      const packDir = writePack(dr, 'evolution', { owns: true })
      write(join(dr, 'agent', 'harness', 'harness_state.json'), '{"v":1}')
      write(join(packDir, 'data', 'harness', 'harness_state.json'), '{"v":2}')
      migratePackDataForSlug(dr, 'evolution')
      const first = snapshot(join(packDir, 'data'))
      migratePackDataForSlug(dr, 'evolution')
      migratePackDataForSlug(dr, 'evolution')
      const second = snapshot(join(packDir, 'data'))
      check(
        'A(d) repeated runs are a no-op (no aside proliferation)',
        JSON.stringify(first) === JSON.stringify(second),
        JSON.stringify(second),
      )
      check('A(d) collision kept exactly one pre-migration copy', first.filter((e) => e.includes('harness_state.json.pre-migration')).length === 1)
      check('A(d) evolution legacy data survived', read(join(packDir, 'data', 'harness', 'harness_state.json')) === '{"v":2}')
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (e) locked child does not block the rest + resumable ────────────────
  {
    const dr = makeRoot()
    try {
      const packDir = writePack(dr, 'memory', { owns: true })
      write(join(dr, 'agent', 'memory', 'locked.txt'), 'L')
      write(join(dr, 'agent', 'memory', 'other.txt'), 'O')

      // Windows-EBUSY simulation, portable to every platform: the seam lets the
      // selfcheck fail exactly one child.
      migratePackDataForSlug(dr, 'memory', (from, to) => {
        if (from.endsWith('locked.txt')) throw new Error('EBUSY (simulated)')
        renameSync(from, to)
      })
      const data = join(packDir, 'data')
      check('A(e) failure on one child does not abort the others', read(join(data, 'other.txt')) === 'O')
      check('A(e) locked child is left for a later run', read(join(dr, 'agent', 'memory', 'locked.txt')) === 'L')
      check('A(e) legacy husk stays while a child remains', existsSync(join(dr, 'agent', 'memory')))

      // Next load of the slug retries the leftover (resumable).
      migratePackDataForSlug(dr, 'memory')
      check('A(e) leftover moves on the next run', read(join(data, 'locked.txt')) === 'L')
      check('A(e) husk removed once empty', !existsSync(join(dr, 'agent', 'memory')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── boot-wide call + unknown slug no-op ─────────────────────────────────
  {
    const dr = makeRoot()
    try {
      const mem = writePack(dr, 'memory', { owns: true })
      const evo = writePack(dr, 'evolution', { owns: true })
      const other = writePack(dr, 'clipboard', { owns: true })
      write(join(dr, 'agent', 'memory', 'MEMORY.md'), 'boot-mem')
      write(join(dr, 'agent', 'harness', 'harness_state.json'), 'boot-harness')
      write(join(dr, 'agent', 'evolution', 'skills', 'x', 'SKILL.md'), 'boot-skill')
      migratePackDataDirs(dr)
      migratePackDataDirs(dr) // idempotent
      check('A(f) boot-wide run migrates memory', read(join(mem, 'data', 'MEMORY.md')) === 'boot-mem')
      check('A(f) boot-wide run migrates harness', read(join(evo, 'data', 'harness', 'harness_state.json')) === 'boot-harness')
      check('A(f) boot-wide run migrates evolution mirror', read(join(evo, 'data', 'evolution', 'skills', 'x', 'SKILL.md')) === 'boot-skill')
      check('A(f) unknown slug has no legacy mapping (no-op, no data dir)', !existsSync(join(other, 'data')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (g) seed copy never ships python bytecode into a fresh dataRoot ────
  {
    const dr = makeRoot()
    const src = mkdtempSync(join(tmpdir(), 'fatiao-seedsrc-'))
    try {
      write(join(src, 'plugin.json'), '{"id":"ddgs"}')
      write(join(src, 'worker.py'), 'print(1)\n')
      write(join(src, 'worker.pyc'), 'bytecode\n')
      write(join(src, 'kb-service', 'jobs.pyc'), 'bytecode\n')
      write(join(src, 'kb-service', '__pycache__', 'jobs.cpython-312.pyc'), 'bytecode\n')
      write(join(src, 'kb-service', '__pycache__', 'notes.txt'), 'keep me\n')
      const dest = join(dr, 'agent', 'plugins', 'ddgs')
      copyTreeFiltered(src, dest)
      check('A(g) seed copy keeps source files', read(join(dest, 'worker.py')) === 'print(1)\n')
      check('A(g) seed copy drops *.pyc', !existsSync(join(dest, 'worker.pyc')))
      check('A(g) seed copy drops nested *.pyc', !existsSync(join(dest, 'kb-service', 'jobs.pyc')))
      check(
        'A(g) seed copy drops __pycache__ trees (incl. non-pyc leaves)',
        !existsSync(join(dest, 'kb-service', '__pycache__')),
      )
    } finally {
      rmSync(dr, { recursive: true, force: true })
      rmSync(src, { recursive: true, force: true })
    }
  }

  console.log(`\n${failed === 0 ? 'OK' : 'FAILED'}: ${failed} failure(s)`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('selfcheck crashed:', err)
  process.exit(1)
})
