#!/usr/bin/env node
/**
 * sessionLayout selfcheck — run:
 *   node apps/desktop/src/main/session/sessionLayout.selfcheck.mjs
 *
 * Gate for the A-class rename of the session-folder artifacts:
 *   pi-sessions/            → transcripts/
 *   pi-subagents/           → subagents/
 *   pi-subagents-state.json → subagents-state.json
 *
 * Asserts the four properties the migration policy promises:
 *   1. an old-only (pre-rename) data dir is still READ correctly
 *   2. the first WRITE creates the new name and moves the old data over losslessly
 *   3. idempotent: a second run of the migration changes nothing
 *   4. a FAILED migration (rename impossible) leaves the old data 100% intact
 *
 * Reverse verification: remove the legacy fallback in `resolveTranscriptDir`
 * (or the `migrateDirIfNeeded` call in `ensureTranscriptDir`) and this file must
 * go red — a pure-source selfcheck would stay green.
 */
import { registerHooks } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Only rewrite OUR extensionless relative imports (a global rewrite also hits
// the vendored runtime's own .js dist files and breaks them).
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      /[\\/]src[\\/]main[\\/]/.test(context.parentURL ?? '') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  TRANSCRIPTS_DIR,
  SUBAGENTS_DIR,
  SUBAGENT_STATE_FILE,
  LEGACY_TRANSCRIPTS_DIR,
  LEGACY_SUBAGENTS_DIR,
  LEGACY_SUBAGENT_STATE_FILE,
  resolveTranscriptDir,
  ensureTranscriptDir,
  resolveSubagentStateFile,
  ensureSubagentsDir,
  migrateSessionLayoutIfNeeded,
} = await import('./sessionLayout.ts')

let failed = 0
function check(label, cond, detail) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label, detail !== undefined ? `| ${detail}` : '')
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-sessionlayout-'))
const read = (p) => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}
const mk = (name) => {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return dir
}
/** Sorted "relpath:content" snapshot of a tree — the loss detector. */
function snapshot(dir) {
  const out = []
  const walk = (base, rel) => {
    let entries
    try {
      entries = readdirSync(join(base, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const next = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(base, next)
      else out.push(`${next}:${readFileSync(join(base, next), 'utf8')}`)
    }
  }
  walk(dir, '')
  return out.join('\n')
}

try {
  // ── 1. names ────────────────────────────────────────────────────────────
  check(
    'new names are the neutral ones',
    TRANSCRIPTS_DIR === 'transcripts' &&
      SUBAGENTS_DIR === 'subagents' &&
      SUBAGENT_STATE_FILE === 'subagents-state.json',
  )
  check(
    'legacy names are pinned to the pre-rename values',
    LEGACY_TRANSCRIPTS_DIR === 'pi-sessions' &&
      LEGACY_SUBAGENTS_DIR === 'pi-subagents' &&
      LEGACY_SUBAGENT_STATE_FILE === 'pi-subagents-state.json',
  )

  // ── 2. READ, old-only data dir (fallback) ───────────────────────────────
  const oldOnly = mk('old-only')
  mkdirSync(join(oldOnly, LEGACY_TRANSCRIPTS_DIR), { recursive: true })
  writeFileSync(join(oldOnly, LEGACY_TRANSCRIPTS_DIR, 'a.jsonl'), '{"a":1}\n', 'utf8')
  writeFileSync(join(oldOnly, LEGACY_SUBAGENT_STATE_FILE), '{"agents":[1]}', 'utf8')
  check(
    'read falls back to pi-sessions/ while only the old name exists',
    resolveTranscriptDir(oldOnly) === join(oldOnly, LEGACY_TRANSCRIPTS_DIR),
  )
  check(
    'read falls back to pi-subagents-state.json while only the old name exists',
    resolveSubagentStateFile(oldOnly) === join(oldOnly, LEGACY_SUBAGENT_STATE_FILE),
  )
  check(
    'a pure read never migrates (old dir still exactly where it was)',
    existsSync(join(oldOnly, LEGACY_TRANSCRIPTS_DIR, 'a.jsonl')) &&
      !existsSync(join(oldOnly, TRANSCRIPTS_DIR)),
  )

  // ── 3. new name wins when both exist ────────────────────────────────────
  const both = mk('both')
  mkdirSync(join(both, TRANSCRIPTS_DIR), { recursive: true })
  mkdirSync(join(both, LEGACY_TRANSCRIPTS_DIR), { recursive: true })
  writeFileSync(join(both, SUBAGENT_STATE_FILE), 'new', 'utf8')
  writeFileSync(join(both, LEGACY_SUBAGENT_STATE_FILE), 'old', 'utf8')
  check(
    'read prefers transcripts/ when both names exist',
    resolveTranscriptDir(both) === join(both, TRANSCRIPTS_DIR),
  )
  check(
    'read prefers subagents-state.json when both names exist',
    resolveSubagentStateFile(both) === join(both, SUBAGENT_STATE_FILE),
  )
  migrateSessionLayoutIfNeeded(both)
  check(
    'migration never overwrites the new file nor deletes the old one',
    readFileSync(join(both, SUBAGENT_STATE_FILE), 'utf8') === 'new' &&
      readFileSync(join(both, LEGACY_SUBAGENT_STATE_FILE), 'utf8') === 'old',
  )

  // ── 4. WRITE on an old-only dir: silent one-time migration ──────────────
  const legacy = mk('legacy')
  mkdirSync(join(legacy, LEGACY_TRANSCRIPTS_DIR), { recursive: true })
  writeFileSync(join(legacy, LEGACY_TRANSCRIPTS_DIR, 'a.jsonl'), '{"a":1}\n', 'utf8')
  writeFileSync(join(legacy, LEGACY_TRANSCRIPTS_DIR, 'b.jsonl'), '{"b":2}\n', 'utf8')
  mkdirSync(join(legacy, LEGACY_SUBAGENTS_DIR, 'agent-1'), { recursive: true })
  writeFileSync(join(legacy, LEGACY_SUBAGENTS_DIR, 'agent-1', 'tool.log'), 'x', 'utf8')
  writeFileSync(join(legacy, LEGACY_SUBAGENT_STATE_FILE), '{"agents":["old-dock-row"]}', 'utf8')
  const before = snapshot(legacy)

  const transcriptsDir = ensureTranscriptDir(legacy)
  const subagentsDir = ensureSubagentsDir(legacy)

  check('first write returns <cwd>/transcripts', transcriptsDir === join(legacy, TRANSCRIPTS_DIR))
  check('first write returns <cwd>/subagents', subagentsDir === join(legacy, SUBAGENTS_DIR))
  check(
    'old transcript files moved over byte-for-byte',
    read(join(legacy, TRANSCRIPTS_DIR, 'a.jsonl')) === '{"a":1}\n' &&
      read(join(legacy, TRANSCRIPTS_DIR, 'b.jsonl')) === '{"b":2}\n',
  )
  check(
    'old subagent work dirs moved over',
    existsSync(join(legacy, SUBAGENTS_DIR, 'agent-1', 'tool.log')),
  )
  check(
    'old snapshot file moved onto subagents-state.json',
    existsSync(join(legacy, SUBAGENT_STATE_FILE)) && !existsSync(join(legacy, LEGACY_SUBAGENT_STATE_FILE)),
  )
  check(
    'no legacy name is left behind once the migration ran',
    readdirSync(legacy).every((n) => !n.startsWith('pi-')),
  )
  // Old vs new content must be identical: renaming only the parent dir is the
  // only transformation allowed (compare as sorted sets — the sort order of the
  // two names differs, the file contents must not).
  const asSet = (text) => text.split('\n').sort().join('\n')
  check(
    'nothing was lost in the move (new tree == old tree, paths rewritten)',
    asSet(snapshot(legacy)) ===
      asSet(
        before
          .replaceAll(LEGACY_TRANSCRIPTS_DIR, TRANSCRIPTS_DIR)
          .replaceAll(LEGACY_SUBAGENTS_DIR, SUBAGENTS_DIR)
          .replaceAll(LEGACY_SUBAGENT_STATE_FILE, SUBAGENT_STATE_FILE),
      ),
  )
  check(
    'reads resolve to the new names after the write',
    resolveTranscriptDir(legacy) === join(legacy, TRANSCRIPTS_DIR) &&
      resolveSubagentStateFile(legacy) === join(legacy, SUBAGENT_STATE_FILE),
  )

  // ── 5. IDEMPOTENT: run the migration again, and again ───────────────────
  const afterFirst = snapshot(legacy)
  migrateSessionLayoutIfNeeded(legacy)
  migrateSessionLayoutIfNeeded(legacy)
  ensureTranscriptDir(legacy)
  ensureSubagentsDir(legacy)
  check('migration + writes are idempotent (second pass changes nothing)', snapshot(legacy) === afterFirst)

  // A racing mkdir can leave an EMPTY new dir next to a populated old one: the
  // migration must drop only that empty dir and still move the data.
  const raced = mk('raced')
  mkdirSync(join(raced, LEGACY_TRANSCRIPTS_DIR), { recursive: true })
  writeFileSync(join(raced, LEGACY_TRANSCRIPTS_DIR, 'r.jsonl'), '{"r":1}\n', 'utf8')
  mkdirSync(join(raced, TRANSCRIPTS_DIR), { recursive: true })
  migrateSessionLayoutIfNeeded(raced)
  check(
    'an empty raced new dir does not block the migration',
    read(join(raced, TRANSCRIPTS_DIR, 'r.jsonl')) === '{"r":1}\n' &&
      !existsSync(join(raced, LEGACY_TRANSCRIPTS_DIR)),
  )

  // Both dirs populated (half-finished migration): merge, never overwrite.
  const half = mk('half')
  mkdirSync(join(half, LEGACY_TRANSCRIPTS_DIR), { recursive: true })
  writeFileSync(join(half, LEGACY_TRANSCRIPTS_DIR, 'shared.jsonl'), 'OLD', 'utf8')
  writeFileSync(join(half, LEGACY_TRANSCRIPTS_DIR, 'only-old.jsonl'), 'OLD-ONLY', 'utf8')
  mkdirSync(join(half, TRANSCRIPTS_DIR), { recursive: true })
  writeFileSync(join(half, TRANSCRIPTS_DIR, 'shared.jsonl'), 'NEW', 'utf8')
  migrateSessionLayoutIfNeeded(half)
  check(
    'half-migrated dir merges the missing file and keeps the new one',
    read(join(half, TRANSCRIPTS_DIR, 'shared.jsonl')) === 'NEW' &&
      read(join(half, TRANSCRIPTS_DIR, 'only-old.jsonl')) === 'OLD-ONLY',
  )
  check(
    'half-migrated dir leaves the colliding legacy file in place (no data loss)',
    read(join(half, LEGACY_TRANSCRIPTS_DIR, 'shared.jsonl')) === 'OLD',
  )

  // ── 6. FAILED migration leaves the old data intact ──────────────────────
  // Failure injection that works for every uid (chmod would not stop root):
  // a regular FILE sits where the new dir must go, so renameSync fails.
  const blocked = mk('blocked')
  mkdirSync(join(blocked, LEGACY_TRANSCRIPTS_DIR), { recursive: true })
  writeFileSync(join(blocked, LEGACY_TRANSCRIPTS_DIR, 'keep.jsonl'), 'KEEP', 'utf8')
  writeFileSync(join(blocked, TRANSCRIPTS_DIR), 'not-a-dir', 'utf8')
  writeFileSync(join(blocked, LEGACY_SUBAGENT_STATE_FILE), '{"agents":["keep"]}', 'utf8')
  mkdirSync(join(blocked, SUBAGENT_STATE_FILE), { recursive: true }) // a dir where the file must go
  let threw = false
  try {
    migrateSessionLayoutIfNeeded(blocked)
  } catch {
    threw = true
  }
  check('a failed migration never throws', !threw)
  check(
    'failed migration keeps every byte of the old transcripts',
    read(join(blocked, LEGACY_TRANSCRIPTS_DIR, 'keep.jsonl')) === 'KEEP',
  )
  check(
    'failed migration never deletes/overwrites a non-empty non-dir target',
    read(join(blocked, TRANSCRIPTS_DIR)) === 'not-a-dir',
  )
  check(
    'failed state-file migration keeps the old snapshot file',
    read(join(blocked, LEGACY_SUBAGENT_STATE_FILE)) === '{"agents":["keep"]}',
  )
  check(
    'read still falls back to the old data after a failed migration',
    resolveTranscriptDir(blocked) === join(blocked, LEGACY_TRANSCRIPTS_DIR) &&
      resolveSubagentStateFile(blocked) === join(blocked, LEGACY_SUBAGENT_STATE_FILE),
  )
  check(
    'a failed write is loud but non-fatal, and repeated calls stay stable',
    (() => {
      let writeThrew = false
      try {
        // mkdirSync cannot create the dir (a file occupies the path) — the
        // failure must surface, unlike the migration which only warns.
        ensureTranscriptDir(blocked)
      } catch {
        writeThrew = true
      }
      return (
        writeThrew && read(join(blocked, LEGACY_TRANSCRIPTS_DIR, 'keep.jsonl')) === 'KEEP'
      )
    })(),
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\nsessionLayout.selfcheck: ${failed === 0 ? 'OK' : `${failed} FAILED`}`)
process.exit(failed === 0 ? 0 : 1)
