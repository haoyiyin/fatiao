#!/usr/bin/env node
/**
 * fileSearch selfcheck — run:
 *   node apps/desktop/src/main/tools/fileSearch.selfcheck.mjs
 *
 * Regression lock for the macOS fresh-install audit finding (2026-09-24):
 * the native indexer scans `basePath` asynchronously after `FileFinder.create`,
 * so the FIRST `file.search` / `file.grep` of a cold process returned
 * `ok:true, total:0` — indistinguishable from "file not found". The fix gates
 * the first search on `waitForIndexReady` (bounded, best-effort).
 *
 * Fail-closed: exits 1 when the very first call in a fresh process misses a
 * fixture that is already on disk.
 */
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

// Same extensionless-relative resolver trick as the sibling selfchecks.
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

const here = dirname(fileURLToPath(import.meta.url))

const root = mkdtempSync(join(tmpdir(), 'fatiao-filesearch-'))
mkdirSync(join(root, 'sessions', '20260924', 'fresh'), { recursive: true })
writeFileSync(
  join(root, 'sessions', '20260924', 'fresh', 'cold-start-needle.md'),
  '# cold start\n\nunique-needle-token\n',
)
process.env.FATIAO_DATA_ROOT = root

let failed = 0
function check(cond, label) {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}`)
  }
}

try {
  const { FILE_SEARCH_TOOLS } = await import(pathToFileURL(join(here, 'fileSearch.ts')).href)
  const search = FILE_SEARCH_TOOLS.find((t) => t.name === 'file.search')
  const grep = FILE_SEARCH_TOOLS.find((t) => t.name === 'file.grep')
  check(Boolean(search && grep), 'file.search + file.grep are declared')

  // FIRST call on a cold process — this is the assertion that failed before the
  // warmup gate (ok:true, total:0).
  const s = await search.fn({ query: 'cold-start-needle' })
  check(s.ok === true, 'file.search first call ok')
  check(
    typeof s.value?.total === 'number' && s.value.total > 0,
    `file.search first call finds the on-disk fixture (total=${s.value?.total})`,
  )

  const g = await grep.fn({ query: 'unique-needle-token' })
  check(g.ok === true, 'file.grep first call ok')
  check(
    typeof g.value?.total === 'number' && g.value.total > 0,
    `file.grep first call finds the on-disk content (total=${g.value?.total})`,
  )

  // The pack （resources/plugins/file/backend.js） ships its own copy of the same
  // warmup gate. Without this the pack-side gate could be deleted and every
  // other check would still pass (round-2 review finding: only the host TS path
  // had a regression lock).
  const packRoot = join(here, '..', '..', '..', 'resources', 'plugins', 'file')
  const packTools = new Map()
  const packBridge = {
    registerTool: (name, fn) => packTools.set(name, fn),
    registerIpcChannel: () => {},
    registerService: () => {},
    registerRetrieval: () => {},
    onLifecycle: () => {},
    host: { call: async () => ({}) },
    require: async (id) => {
      if (id === '@ff-labs/fff-node') return await import('@ff-labs/fff-node')
      throw new Error('unexpected host require: ' + id)
    },
  }
  const pack = await import(pathToFileURL(join(packRoot, 'backend.js')).href)
  await pack.register(packBridge)
  const packSearch = packTools.get('file.search')
  check(Boolean(packSearch), 'file pack registers file.search')
  const ps = await packSearch({ query: 'cold-start-needle' })
  check(ps.ok === true, 'pack file.search first call ok')
  check(
    typeof ps.value?.total === 'number' && ps.value.total > 0,
    `pack file.search first call finds the on-disk fixture (total=${ps.value?.total})`,
  )
} catch (e) {
  failed++
  console.log(`FAIL  selfcheck threw: ${e?.stack || e}`)
} finally {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* watcher may still hold the dir; temp hygiene only */
  }
}

if (failed > 0) {
  console.error(`fileSearch.selfcheck: ${failed} FAILURE(S)`)
  process.exit(1)
}
console.log('fileSearch.selfcheck: OK')
process.exit(0)
