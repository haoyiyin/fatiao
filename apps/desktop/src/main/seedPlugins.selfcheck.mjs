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
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, renameSync, readdirSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { installTsHooks } from '../../scripts/selfcheckHarness.mjs'

// Resolve extensionless relative specifiers (seedPlugins imports './pluginsStore')
// to their TS source, exactly like the sibling selfchecks.
installTsHooks()

const HERE = dirname(fileURLToPath(import.meta.url))
const {
  migratePackDataForSlug,
  migratePackDataDirs,
  copyTreeFiltered,
  migrateRenamedPluginSlugs,
  seedBundledPlugins,
  seedBundledPluginsBoot,
  seedHeavyPackAtomicallySync,
  cleanupStaleSeedScratchDirs,
  LEGACY_SLUG_RENAMES,
  RETIRED_BUNDLED_SLUGS,
  retireBundledSlugs,
} = await import(pathToFileURL(join(HERE, 'seedPlugins.ts')).href)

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

/**
 * findPluginSeedRoot() probes process.cwd(), so a fake bundled seed tree is
 * installed by chdir-ing into a temp dir that has resources/plugins/<slug>/.
 * Restores cwd and removes the temp tree afterwards.
 */
function withSeedRoot(seedSlugs, fn) {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-seedsrc-'))
  for (const [slug, files] of Object.entries(seedSlugs)) {
    for (const [rel, content] of Object.entries(files)) {
      write(join(root, 'resources', 'plugins', slug, rel), content)
    }
  }
  const prev = process.cwd()
  process.chdir(root)
  try {
    return fn()
  } finally {
    process.chdir(prev)
    rmSync(root, { recursive: true, force: true })
  }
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

  // ── (h) seed never creates a pack dir without a manifest ────────────────
  {
    const dr = makeRoot()
    try {
      withSeedRoot(
        {
          'empty-husk': { 'README.txt': 'not a pack\n' },
          good: {
            'plugin.json': JSON.stringify({ id: 'good', name: 'good', api: 2 }, null, 2),
            'backend.js': 'export function register() {}\n',
          },
        },
        () => seedBundledPlugins(dr),
      )
      check('A(h) source without plugin.json is not seeded', !existsSync(join(dr, 'agent', 'plugins', 'empty-husk')))
      check('A(h) manifest-bearing source still seeds', existsSync(join(dr, 'agent', 'plugins', 'good', 'plugin.json')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── Lane C: pack slug rename migration (prompt → soul) + soul retirement ─
  // Historically the migration moved an old-install pack dir to its new slug and
  // refreshed its body. `soul` is now a RETIRED bundled slug (per-bot persona owns
  // identity/style), so the contract is: renames still happen first, but the
  // renamed dir is parked (`soul.retired*`) + tombstoned on the SAME boot, its
  // user config.json survives byte-identical, and fresh seeding never creates
  // `soul/`. The rename itself (prompt → soul) must stay intact.
  check('C LEGACY_SLUG_RENAMES maps prompt → soul', LEGACY_SLUG_RENAMES.prompt === 'soul')
  check("C(0) RETIRED_BUNDLED_SLUGS includes 'soul' (persona replaced the pack)", RETIRED_BUNDLED_SLUGS.has('soul'))

  // ── (a) ancient prompt/ install: renamed, parked + tombstoned same boot ────
  {
    const dr = makeRoot()
    try {
      const promptDir = join(dr, 'agent', 'plugins', 'prompt')
      write(join(promptDir, 'plugin.json'), JSON.stringify({ id: 'prompt', name: 'prompt', api: 2 }, null, 2))
      write(join(promptDir, 'config.json'), '{"prompt":"MY PROMPT"}\n')
      write(join(promptDir, 'stale.js'), 'old body\n')
      withSeedRoot(
        {
          soul: {
            'plugin.json': JSON.stringify({ id: 'soul', name: 'soul', api: 2 }, null, 2),
            'backend.js': 'new backend\n',
            'config.json': '{"prompt":"DEFAULT"}\n',
            'stale.js': 'bundled body\n',
          },
        },
        () => seedBundledPlugins(dr),
      )
      const plugins = join(dr, 'agent', 'plugins')
      const soulDir = join(plugins, 'soul')
      const parked = join(plugins, 'soul.retired')
      check('C(a) legacy prompt dir is gone', !existsSync(promptDir))
      check('C(a) live soul dir never exists (retired)', !existsSync(soulDir))
      check('C(a) renamed install is parked as soul.retired on the same boot', existsSync(join(parked, 'plugin.json')))
      check('C(a) user config.json survives byte-identical', read(join(parked, 'config.json')) === '{"prompt":"MY PROMPT"}\n')
      check('C(a) manifest id follows the rename before retirement', JSON.parse(read(join(parked, 'plugin.json'))).id === 'soul')
      // The pack is retired before the seed loop: its body must NOT be refreshed.
      check('C(a) retired pack body is not refreshed from the bundle', read(join(parked, 'stale.js')) === 'old body\n')
      const uninstalled = JSON.parse(read(join(plugins, 'uninstalled.json')) ?? '[]')
      check('C(a) soul is tombstoned on the same boot', Array.isArray(uninstalled) && uninstalled.includes('soul'))
      // Idempotent second boot: nothing new is parked.
      withSeedRoot(
        { soul: { 'plugin.json': JSON.stringify({ id: 'soul', name: 'soul', api: 2 }, null, 2) } },
        () => seedBundledPlugins(dr),
      )
      check('C(a) second boot parks nothing new', !existsSync(soulDir) && !existsSync(join(plugins, 'soul.retired-2')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (a2) fresh seeding never ships soul/ even with no tombstone ────────────
  {
    const dr = makeRoot()
    try {
      withSeedRoot(
        { soul: { 'plugin.json': JSON.stringify({ id: 'soul', api: 2 }, null, 2) } },
        () => seedBundledPlugins(dr),
      )
      const plugins = join(dr, 'agent', 'plugins')
      check('C(a2) fresh seeding never seeds soul/', !existsSync(join(plugins, 'soul')))
      const uninstalled = JSON.parse(read(join(plugins, 'uninstalled.json')) ?? '[]')
      check('C(a2) fresh seeding tombstones soul', Array.isArray(uninstalled) && uninstalled.includes('soul'))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (b) both dirs present: legacy parked, destination untouched ──────────
  {
    const dr = makeRoot()
    try {
      const promptDir = join(dr, 'agent', 'plugins', 'prompt')
      const soulDir = join(dr, 'agent', 'plugins', 'soul')
      write(join(promptDir, 'plugin.json'), JSON.stringify({ id: 'prompt', api: 2 }, null, 2))
      write(join(promptDir, 'config.json'), '{"prompt":"LEGACY"}\n')
      write(join(soulDir, 'plugin.json'), JSON.stringify({ id: 'soul', api: 2 }, null, 2))
      write(join(soulDir, 'config.json'), '{"prompt":"NEW"}\n')
      migrateRenamedPluginSlugs(dr)
      check('C(b) legacy parked as <slug>.pre-migration', existsSync(join(dr, 'agent', 'plugins', 'prompt.pre-migration', 'config.json')))
      check('C(b) parked legacy keeps its config', read(join(dr, 'agent', 'plugins', 'prompt.pre-migration', 'config.json')) === '{"prompt":"LEGACY"}\n')
      check('C(b) destination untouched', read(join(soulDir, 'config.json')) === '{"prompt":"NEW"}\n')
      check('C(b) original legacy dir moved (never copied)', !existsSync(promptDir))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (c) key maps follow the rename ───────────────────────────────────────
  {
    const dr = makeRoot()
    try {
      const plugins = join(dr, 'agent', 'plugins')
      mkdirSync(plugins, { recursive: true })
      write(join(plugins, 'disabled.json'), JSON.stringify(['prompt', 'other'], null, 2))
      write(join(plugins, 'uninstalled.json'), JSON.stringify(['prompt'], null, 2))
      write(
        join(dr, 'agent', 'workshop-subscriptions.json'),
        JSON.stringify(
          {
            '3790848323': { kind: 'plugin', slug: 'prompt', sig: 'sig-1' },
            '888': { kind: 'skill', slug: 'prompt' },
          },
          null,
          2,
        ),
      )
      migrateRenamedPluginSlugs(dr)
      const disabled = JSON.parse(read(join(plugins, 'disabled.json')))
      check(
        'C(c) disabled.json slug mapped, other rows kept',
        disabled.includes('soul') && !disabled.includes('prompt') && disabled.includes('other'),
      )
      const uninstalled = JSON.parse(read(join(plugins, 'uninstalled.json')))
      check('C(c) uninstalled.json slug mapped', uninstalled.includes('soul') && !uninstalled.includes('prompt'))
      const subs = JSON.parse(read(join(dr, 'agent', 'workshop-subscriptions.json')))
      check('C(c) plugin subscription slug mapped + sig kept', subs['3790848323'].slug === 'soul' && subs['3790848323'].sig === 'sig-1')
      check('C(c) skill subscription left alone', subs['888'].slug === 'prompt')
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (c2) duplicate subscription row is collapsed, not duplicated ──────────
  {
    const dr = makeRoot()
    try {
      write(
        join(dr, 'agent', 'workshop-subscriptions.json'),
        JSON.stringify(
          {
            '1': { kind: 'plugin', slug: 'prompt', sig: 'old' },
            '2': { kind: 'plugin', slug: 'soul', sig: 'new' },
          },
          null,
          2,
        ),
      )
      migrateRenamedPluginSlugs(dr)
      const subs = JSON.parse(read(join(dr, 'agent', 'workshop-subscriptions.json')))
      check('C(c2) stale old-slug row deleted when target row exists', subs['1'] === undefined)
      check('C(c2) existing target row kept', subs['2'].slug === 'soul' && subs['2'].sig === 'new')
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (c3) a tombstoned old slug is NOT re-seeded under the new slug ────────
  {
    const dr = makeRoot()
    try {
      mkdirSync(join(dr, 'agent', 'plugins'), { recursive: true })
      write(join(dr, 'agent', 'plugins', 'uninstalled.json'), JSON.stringify(['prompt'], null, 2))
      withSeedRoot(
        { soul: { 'plugin.json': JSON.stringify({ id: 'soul', api: 2 }, null, 2) } },
        () => seedBundledPlugins(dr),
      )
      check('C(c3) tombstoned old slug not revived as soul', !existsSync(join(dr, 'agent', 'plugins', 'soul')))
      const uninstalled = JSON.parse(read(join(dr, 'agent', 'plugins', 'uninstalled.json')))
      check('C(c3) tombstone follows the rename', uninstalled.includes('soul') && !uninstalled.includes('prompt'))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (d) idempotent: second pass is a no-op, no aside proliferation ────────
  {
    const dr = makeRoot()
    try {
      const promptDir = join(dr, 'agent', 'plugins', 'prompt')
      write(join(promptDir, 'plugin.json'), JSON.stringify({ id: 'prompt', api: 2 }, null, 2))
      write(join(promptDir, 'config.json'), '{"prompt":"IDEM"}\n')
      const seed = { soul: { 'plugin.json': JSON.stringify({ id: 'soul', api: 2 }, null, 2), 'body.js': 'x\n' } }
      withSeedRoot(seed, () => seedBundledPlugins(dr))
      const first = snapshot(join(dr, 'agent', 'plugins'))
      withSeedRoot(seed, () => seedBundledPlugins(dr))
      const second = snapshot(join(dr, 'agent', 'plugins'))
      check('C(d) repeated runs are a no-op', JSON.stringify(first) === JSON.stringify(second), JSON.stringify(second))
      check('C(d) no prompt.pre-migration-2 proliferation', !existsSync(join(dr, 'agent', 'plugins', 'prompt.pre-migration-2')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── (e) a bundled pack refresh reaches an EXISTING install (version-aware) ──
  // First-install-only seeding meant a fix shipped inside the app's own bundled
  // pack never reached a machine that already had that pack on disk: a provider
  // pack at 1.1.3 wrote a plaintext apiKey into provider.json, 1.2.0 moved to the
  // loopback proxy, and upgraders kept 1.1.3 with the key.
  {
    const dr = makeRoot()
    try {
      const inst = join(dr, 'agent', 'plugins', 'pack')
      write(join(inst, 'plugin.json'), JSON.stringify({ id: 'pack', api: 2, version: '1.1.3' }, null, 2))
      write(join(inst, 'backend.js'), 'old backend\n')
      write(join(inst, 'provider.json'), '{"apiKey":"sk-plaintext"}\n')
      write(join(inst, 'config.json'), '{"user":"KEEP ME"}\n')
      write(join(inst, 'data', 'state.json'), '{"user data":true}\n')
      const seed = { pack: {
        'plugin.json': JSON.stringify({ id: 'pack', api: 2, version: '1.2.0' }, null, 2),
        'backend.js': 'new backend\n',
        'provider.json': '{"baseUrl":"http://127.0.0.1:17893/v1","auth":"public"}\n',
        'config.json': '{"user":"BUNDLED DEFAULT"}\n',
      } }
      withSeedRoot(seed, () => seedBundledPlugins(dr))
      check('E(e1) newer bundled pack refreshes the installed body', read(join(inst, 'backend.js')) === 'new backend\n', read(join(inst, 'backend.js')))
      check('E(e2) the bundled manifest version lands', JSON.parse(read(join(inst, 'plugin.json'))).version === '1.2.0')
      // the whole point: the plaintext key must be gone, replaced by the loopback baseUrl
      check('E(e3) stale provider payload is replaced, not merged', read(join(inst, 'provider.json')) === '{"baseUrl":"http://127.0.0.1:17893/v1","auth":"public"}\n', read(join(inst, 'provider.json')))
      check('E(e4) the user\'s config.json is never overwritten', read(join(inst, 'config.json')) === '{"user":"KEEP ME"}\n', read(join(inst, 'config.json')))
      check('E(e5) in-pack user data survives the refresh', read(join(inst, 'data', 'state.json')) === '{"user data":true}\n')

      // idempotent: the second pass sees equal versions and must not rewrite anything
      const before = snapshot(join(dr, 'agent', 'plugins'))
      withSeedRoot(seed, () => seedBundledPlugins(dr))
      check('E(e6) equal versions are a no-op', JSON.stringify(snapshot(join(dr, 'agent', 'plugins'))) === JSON.stringify(before))

      // a NEWER local install is never rolled back by an older bundle
      write(join(inst, 'plugin.json'), JSON.stringify({ id: 'pack', api: 2, version: '1.9.0' }, null, 2))
      write(join(inst, 'backend.js'), 'locally newer\n')
      withSeedRoot(seed, () => seedBundledPlugins(dr))
      check('E(e7) a newer installed pack is not downgraded', read(join(inst, 'backend.js')) === 'locally newer\n' && JSON.parse(read(join(inst, 'plugin.json'))).version === '1.9.0')

      // an unparsable installed version keeps the installed copy (safe direction)
      write(join(inst, 'plugin.json'), '{ not json')
      write(join(inst, 'backend.js'), 'unparsable stays\n')
      withSeedRoot(seed, () => seedBundledPlugins(dr))
      check('E(e8) an unreadable installed manifest is left alone', read(join(inst, 'backend.js')) === 'unparsable stays\n')

      // a loopback-bind fix landed in backend.js while plugin.json stayed at
      // 1.2.0 → version-only refresh never shipped it.
      // EQUAL version + different body must refresh.
      write(join(inst, 'plugin.json'), JSON.stringify({ id: 'pack', api: 2, version: '1.2.0' }, null, 2))
      write(join(inst, 'backend.js'), 'pre-fix backend\n')
      withSeedRoot(seed, () => seedBundledPlugins(dr))
      check('E(e9) equal version + different body refreshes', read(join(inst, 'backend.js')) === 'new backend\n', read(join(inst, 'backend.js')))
      check('E(e9) equal version + different body keeps the user\'s config.json', read(join(inst, 'config.json')) === '{"user":"KEEP ME"}\n')

      // EQUAL version + identical body ⇒ not a single write (no boot churn).
      // A sentinel mtime only survives if copyFileSync never ran.
      const sentinel = new Date('2001-02-03T04:05:06.000Z')
      utimesSync(join(inst, 'backend.js'), sentinel, sentinel)
      const beforeIdem = snapshot(join(dr, 'agent', 'plugins'))
      withSeedRoot(seed, () => seedBundledPlugins(dr))
      check(
        'E(e10) equal version + identical body is not rewritten',
        statSync(join(inst, 'backend.js')).mtimeMs === sentinel.getTime(),
        `mtime ${statSync(join(inst, 'backend.js')).mtimeMs} != ${sentinel.getTime()}`,
      )
      check(
        'E(e10) equal version + identical body leaves the tree byte-identical',
        JSON.stringify(snapshot(join(dr, 'agent', 'plugins'))) === JSON.stringify(beforeIdem),
      )
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── Lane B: agent-bot → agents keeps the user's in-pack data ─────────────
  // The pack keeps its runtime store INSIDE its own dir (data/agents.json,
  // data/channels/<id>/bots.json secrets, config.json). A slug rename must
  // carry that data across — including when the workshop already delivered the
  // new-slug dir and the user's data only exists under the old slug.
  check('B LEGACY_SLUG_RENAMES maps agent-bot → agents', LEGACY_SLUG_RENAMES['agent-bot'] === 'agents')

  // (i) only the legacy dir → whole-dir rename carries the user data along.
  {
    const dr = makeRoot()
    try {
      const legacy = join(dr, 'agent', 'plugins', 'agent-bot')
      write(join(legacy, 'plugin.json'), JSON.stringify({ id: 'agent-bot', api: 2 }, null, 2))
      write(join(legacy, 'config.json'), '{"agentName":"MY AGENT"}\n')
      write(join(legacy, 'data', 'agents.json'), '{"agents":[{"id":"a1"}]}\n')
      write(join(legacy, 'data', 'channels', 'feishu', 'bots.json'), '{"secret":"tok"}\n')
      migrateRenamedPluginSlugs(dr)
      const dest = join(dr, 'agent', 'plugins', 'agents')
      check('B(i) legacy dir renamed to agents', existsSync(join(dest, 'plugin.json')) && !existsSync(legacy))
      check('B(i) agents.json survives byte-identical', read(join(dest, 'data', 'agents.json')) === '{"agents":[{"id":"a1"}]}\n')
      check('B(i) channel bot secret survives', read(join(dest, 'data', 'channels', 'feishu', 'bots.json')) === '{"secret":"tok"}\n')
      check('B(i) user config survives', read(join(dest, 'config.json')) === '{"agentName":"MY AGENT"}\n')
      check('B(i) manifest id follows the dir', JSON.parse(read(join(dest, 'plugin.json'))).id === 'agents')
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // (ii) BOTH dirs: new dir delivered, user data only in the old dir → merge.
  {
    const dr = makeRoot()
    try {
      const legacy = join(dr, 'agent', 'plugins', 'agent-bot')
      const dest = join(dr, 'agent', 'plugins', 'agents')
      write(join(legacy, 'plugin.json'), JSON.stringify({ id: 'agent-bot', api: 2 }, null, 2))
      write(join(legacy, 'config.json'), '{"agentName":"LEGACY"}\n')
      write(join(legacy, 'data', 'agents.json'), '{"agents":[{"id":"mine"}]}\n')
      write(join(legacy, 'data', 'channels', 'feishu', 'bots.json'), '{"secret":"tok"}\n')
      write(join(dest, 'plugin.json'), JSON.stringify({ id: 'agents', api: 2 }, null, 2))
      write(join(dest, 'backend.js'), 'new body\n')
      migrateRenamedPluginSlugs(dr)
      check('B(ii) user agents.json moved into the new dir', read(join(dest, 'data', 'agents.json')) === '{"agents":[{"id":"mine"}]}\n')
      check('B(ii) channel bot secret moved into the new dir', read(join(dest, 'data', 'channels', 'feishu', 'bots.json')) === '{"secret":"tok"}\n')
      check('B(ii) user config.json moved into the new dir', read(join(dest, 'config.json')) === '{"agentName":"LEGACY"}\n')
      check('B(ii) delivered body untouched', read(join(dest, 'backend.js')) === 'new body\n')
      check('B(ii) old dir parked (never silently dropped)', !existsSync(legacy) && existsSync(join(dr, 'agent', 'plugins', 'agent-bot.pre-migration')))
      check('B(ii) parked residue keeps the old manifest', existsSync(join(dr, 'agent', 'plugins', 'agent-bot.pre-migration', 'plugin.json')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // (iii) destination already holds newer files → neither side overwritten.
  {
    const dr = makeRoot()
    try {
      const legacy = join(dr, 'agent', 'plugins', 'agent-bot')
      const dest = join(dr, 'agent', 'plugins', 'agents')
      write(join(legacy, 'plugin.json'), JSON.stringify({ id: 'agent-bot', api: 2 }, null, 2))
      write(join(legacy, 'config.json'), '{"agentName":"LEGACY"}\n')
      write(join(legacy, 'data', 'agents.json'), '{"agents":[{"id":"legacy"}]}\n')
      write(join(legacy, 'data', 'only-legacy.json'), '{"x":1}\n')
      write(join(dest, 'plugin.json'), JSON.stringify({ id: 'agents', api: 2 }, null, 2))
      write(join(dest, 'config.json'), '{"agentName":"NEWER"}\n')
      write(join(dest, 'data', 'agents.json'), '{"agents":[{"id":"newer"}]}\n')
      migrateRenamedPluginSlugs(dr)
      check('B(iii) newer agents.json wins', read(join(dest, 'data', 'agents.json')) === '{"agents":[{"id":"newer"}]}\n')
      check('B(iii) colliding legacy agents.json kept aside', read(join(dest, 'data', 'agents.json.pre-migration')) === '{"agents":[{"id":"legacy"}]}\n')
      check('B(iii) non-colliding legacy data moves in', read(join(dest, 'data', 'only-legacy.json')) === '{"x":1}\n')
      check('B(iii) newer config.json wins', read(join(dest, 'config.json')) === '{"agentName":"NEWER"}\n')
      check('B(iii) colliding legacy config kept as config.json.pre-migration', read(join(dest, 'config.json.pre-migration')) === '{"agentName":"LEGACY"}\n')
      check('B(iii) legacy dir parked', !existsSync(legacy) && existsSync(join(dr, 'agent', 'plugins', 'agent-bot.pre-migration')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // (iv) idempotent: a second pass changes nothing, no aside proliferation.
  {
    const dr = makeRoot()
    try {
      const legacy = join(dr, 'agent', 'plugins', 'agent-bot')
      const dest = join(dr, 'agent', 'plugins', 'agents')
      write(join(legacy, 'plugin.json'), JSON.stringify({ id: 'agent-bot', api: 2 }, null, 2))
      write(join(legacy, 'data', 'agents.json'), '{"agents":[]}\n')
      write(join(dest, 'plugin.json'), JSON.stringify({ id: 'agents', api: 2 }, null, 2))
      migrateRenamedPluginSlugs(dr)
      const first = snapshot(join(dr, 'agent', 'plugins'))
      migrateRenamedPluginSlugs(dr)
      const second = snapshot(join(dr, 'agent', 'plugins'))
      check('B(iv) second pass is a no-op', JSON.stringify(first) === JSON.stringify(second), JSON.stringify(second))
      check('B(iv) no aside proliferation', !existsSync(join(dr, 'agent', 'plugins', 'agent-bot.pre-migration-2')))
      check('B(iv) user data landed', read(join(dest, 'data', 'agents.json')) === '{"agents":[]}\n')
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── C. retired bundled packs (feature moved into the host) ────────────────
  // The pack that owned a feature keeps living in `<dataRoot>/agent/plugins`
  // after the feature moves into the host, and then it competes with the host
  // for the very tool names / seats the host now owns. retireBundledSlugs must
  // park it aside and tombstone it, without destroying anything.
  check('C(0) RETIRED_BUNDLED_SLUGS names models', RETIRED_BUNDLED_SLUGS.has('models'))
  check('C(0a) RETIRED_BUNDLED_SLUGS includes legacy decisions pack', RETIRED_BUNDLED_SLUGS.has('decisions'))
  check('C(0b) RETIRED_BUNDLED_SLUGS includes legacy phone pack', RETIRED_BUNDLED_SLUGS.has('phone'))
  check('C(0c) RETIRED_BUNDLED_SLUGS includes feishu-channel', RETIRED_BUNDLED_SLUGS.has('feishu-channel'))
  check('C(0d) RETIRED_BUNDLED_SLUGS includes qq-channel', RETIRED_BUNDLED_SLUGS.has('qq-channel'))
  check('C(0e) RETIRED_BUNDLED_SLUGS includes signal-channel', RETIRED_BUNDLED_SLUGS.has('signal-channel'))
  check('C(0f) RETIRED_BUNDLED_SLUGS includes telegram-channel', RETIRED_BUNDLED_SLUGS.has('telegram-channel'))
  check('C(0g) RETIRED_BUNDLED_SLUGS includes wechat-channel', RETIRED_BUNDLED_SLUGS.has('wechat-channel'))
  check('C(0h) RETIRED_BUNDLED_SLUGS includes clipboard', RETIRED_BUNDLED_SLUGS.has('clipboard'))
  check('C(0i) RETIRED_BUNDLED_SLUGS includes notify', RETIRED_BUNDLED_SLUGS.has('notify'))
  check('C(0j) RETIRED_BUNDLED_SLUGS includes jev', RETIRED_BUNDLED_SLUGS.has('jev'))
  {
    const dr = makeRoot()
    try {
      const slug = 'models'
      const dir = join(dr, 'agent', 'plugins', slug)
      write(join(dir, 'plugin.json'), JSON.stringify({ id: slug, api: 2 }, null, 2))
      write(join(dir, 'config.json'), '{"keep":"user value"}\n')
      write(join(dir, 'data', 'notes.json'), '{"mine":true}\n')
      // A disabled row must be cleared: the pack is gone, not switched off.
      write(join(dr, 'agent', 'plugins', 'disabled.json'), JSON.stringify([slug], null, 2))

      const parked = retireBundledSlugs(dr)
      check('C(i) the installed dir is parked aside', parked === 1 && !existsSync(dir))
      check('C(i) parked dir keeps the user config + data', read(join(dr, 'agent', 'plugins', `${slug}.retired`, 'config.json')) === '{"keep":"user value"}\n'
        && existsSync(join(dr, 'agent', 'plugins', `${slug}.retired`, 'data', 'notes.json')))
      const tomb = JSON.parse(read(join(dr, 'agent', 'plugins', 'uninstalled.json')) ?? '[]')
      check('C(ii) the slug is tombstoned (never re-seeded, never re-imported)', Array.isArray(tomb) && tomb.includes(slug))
      check('C(ii) the disabled row is cleared', JSON.parse(read(join(dr, 'agent', 'plugins', 'disabled.json')) ?? '[]').length === 0)

      // Idempotent: a steady-state boot parks nothing and does not pile up asides.
      check('C(iii) second pass parks nothing', retireBundledSlugs(dr) === 0)
      check('C(iii) no aside proliferation', !existsSync(join(dr, 'agent', 'plugins', `${slug}.retired-2`)))

      // A tombstone left by an earlier boot is not duplicated.
      const tomb2 = JSON.parse(read(join(dr, 'agent', 'plugins', 'uninstalled.json')) ?? '[]')
      check('C(iv) tombstone is not duplicated', tomb2.filter((x) => x === slug).length === 1)
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }
  // Simulate a legacy `decisions` pack on disk: must be parked + tombstoned.
  {
    const dr = makeRoot()
    try {
      const slug = 'decisions'
      const dir = join(dr, 'agent', 'plugins', slug)
      write(join(dir, 'plugin.json'), JSON.stringify({ id: slug, api: 2 }, null, 2))
      write(join(dir, 'config.json'), '{"user":"decisions-value"}\n')
      write(join(dir, 'data', 'analytics.json'), '{"events":[]}\n')
      write(join(dr, 'agent', 'plugins', 'disabled.json'), JSON.stringify([slug], null, 2))

      const parked = retireBundledSlugs(dr)
      check('C(vi) decisions dir is parked aside', parked === 1 && !existsSync(dir))
      check('C(vii) parked decisions keeps user config + data', read(join(dr, 'agent', 'plugins', `${slug}.retired`, 'config.json')) === '{"user":"decisions-value"}\n'
        && existsSync(join(dr, 'agent', 'plugins', `${slug}.retired`, 'data', 'analytics.json')))
      const tomb = JSON.parse(read(join(dr, 'agent', 'plugins', 'uninstalled.json')) ?? '[]')
      check('C(viii) decisions is tombstoned', Array.isArray(tomb) && tomb.includes(slug))
      check('C(ix) disabled row cleared for decisions', JSON.parse(read(join(dr, 'agent', 'plugins', 'disabled.json')) ?? '[]').length === 0)
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }
  {
    // No dir on disk but the tombstone is missing (user wiped the dir, kept the
    // profile): the tombstone must still be written, otherwise the next seed or
    // workshop delivery resurrects the pack.
    const dr = makeRoot()
    try {
      check('C(v) no dir -> still tombstoned, nothing parked', retireBundledSlugs(dr) === 0
        && JSON.parse(read(join(dr, 'agent', 'plugins', 'uninstalled.json')) ?? '[]').includes('models'))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── D. #318 upgrade order: rename legacy `agent-bot/` BEFORE retirement ───
  // `agents` is a RETIRED slug. The old order ran retireBundledSlugs first, so a
  // legacy `agent-bot/` dir was renamed to `agents/` after retirement had already
  // run — the retired pack stayed alive (and loadable) until the NEXT boot.
  {
    const dr = makeRoot()
    try {
      const legacy = join(dr, 'agent', 'plugins', 'agent-bot')
      write(join(legacy, 'plugin.json'), JSON.stringify({ id: 'agent-bot', api: 2 }, null, 2))
      write(join(legacy, 'config.json'), '{"agentName":"LEGACY"}\n')
      write(join(legacy, 'data', 'agents.json'), '{"agents":[{"id":"a1"}]}\n')

      seedBundledPlugins(dr)

      const plugins = join(dr, 'agent', 'plugins')
      check('D(i) first boot renames agent-bot → agents', !existsSync(join(plugins, 'agent-bot')))
      check('D(ii) first boot parks the retired agents dir', !existsSync(join(plugins, 'agents')) && existsSync(join(plugins, 'agents.retired')))
      check('D(iii) parked agents keeps the user config + data', read(join(plugins, 'agents.retired', 'config.json')) === '{"agentName":"LEGACY"}\n'
        && read(join(plugins, 'agents.retired', 'data', 'agents.json')) === '{"agents":[{"id":"a1"}]}\n')
      const tomb = JSON.parse(read(join(plugins, 'uninstalled.json')) ?? '[]')
      check('D(iv) agents is tombstoned on the same boot', Array.isArray(tomb) && tomb.includes('agents'))
      // Idempotent second boot: nothing renamed, nothing piled up.
      seedBundledPlugins(dr)
      check('D(v) second boot parks nothing new', !existsSync(join(plugins, 'agents')) && !existsSync(join(plugins, 'agents.retired-2')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── E. #318 atomic heavy-pack staging ─────────────────────────────────────
  // Heavy packs must never be observable at `<pluginsRoot>/<slug>` while they
  // are missing plugin.json (pluginsStore logged "skip empty pack dir" and
  // migrateLegacyPlugin rewrote a half-copied PLUGIN.md into plugin.json).
  {
    const dr = makeRoot()
    try {
      const plugins = join(dr, 'agent', 'plugins')
      mkdirSync(plugins, { recursive: true })

      const writeSrcPack = (dir, version, marker) => {
        write(join(dir, 'plugin.json'), JSON.stringify({ id: 'knowledge', name: 'Knowledge', version, api: 2 }, null, 2))
        write(join(dir, 'PLUGIN.md'), `name: knowledge\nversion: ${version}\n`)
        write(join(dir, 'body.bin'), marker)
      }

      // (E1) cold install: nothing appears at dest until the whole pack is staged.
      const srcV1 = join(dr, 'seed', 'knowledge')
      writeSrcPack(srcV1, '1.0.0', 'v1-body')
      const dest = join(plugins, 'knowledge')
      let sawPartialOnCold = false
      let stagedHadManifest = false
      seedHeavyPackAtomicallySync({
        slug: 'knowledge',
        src: srcV1,
        dest,
        root: plugins,
        onStaged: (staged) => {
          if (existsSync(dest)) sawPartialOnCold = true
          stagedHadManifest = existsSync(join(staged, 'plugin.json'))
        },
      })
      check('E(i) staging never exposes a half-copied dest dir', !sawPartialOnCold)
      check('E(ii) staged tree is only swapped in once plugin.json exists', stagedHadManifest)
      check('E(iii) pack lands complete + no scratch dirs left',
        JSON.parse(read(join(dest, 'plugin.json'))).version === '1.0.0'
          && read(join(dest, 'body.bin')) === 'v1-body'
          && !readdirSync(plugins).some((n) => n.startsWith('.seed-tmp-') || n.includes('.seed-old')))

      // (E4) refresh: user config.json + data/ survive, old tree stays complete
      // at dest for the whole staging window (never a partial new pack).
      write(join(dest, 'config.json'), '{"user":"keep-me"}\n')
      write(join(dest, 'data', 'notes.json'), '{"mine":true}\n')
      const srcV2 = join(dr, 'seed', 'knowledge-v2')
      writeSrcPack(srcV2, '2.0.0', 'v2-body')
      let oldStillComplete = false
      seedHeavyPackAtomicallySync({
        slug: 'knowledge',
        src: srcV2,
        dest,
        root: plugins,
        onStaged: () => {
          oldStillComplete = JSON.parse(read(join(dest, 'plugin.json'))).version === '1.0.0'
        },
      })
      check('E(iv) refresh never exposes a partial new pack at dest', oldStillComplete)
      check('E(v) refresh swaps in the new body', JSON.parse(read(join(dest, 'plugin.json'))).version === '2.0.0'
        && read(join(dest, 'body.bin')) === 'v2-body')
      check('E(vi) user config.json + data/ survive the refresh', read(join(dest, 'config.json')) === '{"user":"keep-me"}\n'
        && read(join(dest, 'data', 'notes.json')) === '{"mine":true}\n')

      // (E7) failure during staging: no scratch dir, previous pack untouched.
      const srcBroken = join(dr, 'seed', 'knowledge-broken')
      write(join(srcBroken, 'PLUGIN.md'), 'name: knowledge\nversion: 9.9.9\n')
      write(join(srcBroken, 'body.bin'), 'broken-body')
      let threw = false
      try {
        seedHeavyPackAtomicallySync({ slug: 'knowledge', src: srcBroken, dest, root: plugins })
      } catch {
        threw = true
      }
      check('E(vii) a pack without plugin.json is rejected', threw)
      check('E(viii) failed staging cleans up + leaves the old pack intact',
        JSON.parse(read(join(dest, 'plugin.json'))).version === '2.0.0'
          && read(join(dest, 'body.bin')) === 'v2-body'
          && !readdirSync(plugins).some((n) => n.startsWith('.seed-tmp-')))
      // (E9) a throwing test seam (crash between staging and swap) also cleans up.
      let threw2 = false
      try {
        seedHeavyPackAtomicallySync({
          slug: 'knowledge',
          src: srcV2,
          dest,
          root: plugins,
          onStaged: () => {
            throw new Error('injected crash before swap')
          },
        })
      } catch {
        threw2 = true
      }
      check('E(ix) injected pre-swap failure leaves old pack + no scratch dir', threw2
        && JSON.parse(read(join(dest, 'plugin.json'))).version === '2.0.0'
        && !readdirSync(plugins).some((n) => n.startsWith('.seed-tmp-')))

      // (E10) stale scratch from a crashed boot: tmp removed, parked old tree
      // restored when its slug is missing (it is the user's only copy).
      write(join(plugins, '.seed-tmp-knowledge-999999-0', 'partial.bin'), 'x')
      write(join(plugins, 'proactive.seed-old-999999', 'plugin.json'), '{"id":"proactive","version":"1.0.0"}\n')
      const handled = cleanupStaleSeedScratchDirs(plugins)
      check('E(x) stale .seed-tmp is swept', !existsSync(join(plugins, '.seed-tmp-knowledge-999999-0')) && handled >= 1)
      check('E(xi) orphaned .seed-old is restored to its slug', existsSync(join(plugins, 'proactive', 'plugin.json'))
        && !existsSync(join(plugins, 'proactive.seed-old-999999')))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // (#31) knowledge is workshop-only: never seeded, never retired/parked.
  {
    const dr = makeRoot()
    try {
      // Pre-existing manually-installed knowledge must survive untouched.
      writePack(dr, 'knowledge')
      write(join(dr, 'agent', 'plugins', 'knowledge', 'data', 'notes.json'), '{"mine":true}')
      seedBundledPlugins(dr)
      const boot = seedBundledPluginsBoot(dr)
      await boot.heavyPromise
      check('#31 pre-existing knowledge is NOT parked/retired/deleted by seed paths',
        existsSync(join(dr, 'agent', 'plugins', 'knowledge', 'plugin.json'))
        && read(join(dr, 'agent', 'plugins', 'knowledge', 'data', 'notes.json')) === '{"mine":true}'
        && !RETIRED_BUNDLED_SLUGS.has('knowledge'))
      // Fresh dataRoot: neither path seeds knowledge (seed source is the real bundle dir
      // when run in-repo; assert the dest was not created from a fresh root that had none,
      // plus the boot heavySeeded list does not contain knowledge).
      const fresh = makeRoot()
      try {
        const b2 = seedBundledPluginsBoot(fresh)
        await b2.heavyPromise
        check('#31 fresh boot does not report knowledge in heavySeeded', !b2.heavySeeded.includes('knowledge'))
        const { knowledgeWanted } = await import(pathToFileURL(join(HERE, 'pluginHost', 'knowledgePort.ts')).href)
        seedBundledPlugins(fresh)
        // On a fresh root with no manual install, wanted is false unless a real
        // workshop install seeded it — seedBundledPlugins must not have created it
        // in a way that makes it wanted from the bundle alone. (In-repo runs copy
        // the real bundle; knowledge must be skipped by WORKSHOP_ONLY_SEED_SKIP.)
        check('#31 fresh seedBundledPlugins does not seed knowledge', !existsSync(join(fresh, 'agent', 'plugins', 'knowledge', 'plugin.json')) || knowledgeWanted(fresh) === false ? !existsSync(join(fresh, 'agent', 'plugins', 'knowledge', 'plugin.json')) : false,
          'knowledge seeded from bundle on fresh root')
        check('#31 knowledgeWanted(fresh without manual install) is false', knowledgeWanted(fresh) === false)
      } finally { rmSync(fresh, { recursive: true, force: true }) }
    } finally { rmSync(dr, { recursive: true, force: true }) }
  }

  // proactive is workshop-only (like knowledge #31): never seeded, never retired/parked.
  {
    const dr = makeRoot()
    try {
      // Pre-existing manually-installed proactive must survive untouched.
      writePack(dr, 'proactive')
      write(join(dr, 'agent', 'plugins', 'proactive', 'data', 'notes.json'), '{"mine":true}')
      write(join(dr, 'agent', 'plugins', 'proactive', 'config.json'), '{"user":"keep-me"}')
      seedBundledPlugins(dr)
      const boot = seedBundledPluginsBoot(dr)
      await boot.heavyPromise
      check('proactive pre-existing copy is NOT parked/retired/deleted by seed paths',
        existsSync(join(dr, 'agent', 'plugins', 'proactive', 'plugin.json'))
        && read(join(dr, 'agent', 'plugins', 'proactive', 'data', 'notes.json')) === '{"mine":true}'
        && read(join(dr, 'agent', 'plugins', 'proactive', 'config.json')) === '{"user":"keep-me"}'
        && !RETIRED_BUNDLED_SLUGS.has('proactive'))
      // Fresh dataRoot: neither path seeds proactive (WORKSHOP_ONLY_SEED_SKIP).
      const fresh = makeRoot()
      try {
        const b2 = seedBundledPluginsBoot(fresh)
        await b2.heavyPromise
        check('proactive fresh boot does not report proactive in heavySeeded', !b2.heavySeeded.includes('proactive'))
        seedBundledPlugins(fresh)
        check('proactive fresh seedBundledPlugins does not seed proactive', !existsSync(join(fresh, 'agent', 'plugins', 'proactive', 'plugin.json')))
        check('proactive fresh boot does not seed proactive', !existsSync(join(fresh, 'agent', 'plugins', 'proactive', 'plugin.json')))
      } finally { rmSync(fresh, { recursive: true, force: true }) }
    } finally { rmSync(dr, { recursive: true, force: true }) }
  }

  console.log(`\n${failed === 0 ? 'OK' : 'FAILED'}: ${failed} failure(s)`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('selfcheck crashed:', err)
  process.exit(1)
})
