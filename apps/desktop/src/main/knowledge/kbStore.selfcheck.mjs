#!/usr/bin/env node
/**
 * kbStore selfcheck — run:
 *   node apps/desktop/src/main/knowledge/kbStore.selfcheck.mjs
 *
 * Imports the REAL kbStore.ts via Node typeless ESM. Uses a temp dataRoot.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const store = await import('./kbStore.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-kbstore-'))
try {
  store.init(root)
  const a = store.create('Alpha')
  const b = store.create('Beta')
  check(a.name === 'Alpha' && b.name === 'Beta', 'create two KBs')

  const same = store.rename(a.id, 'Alpha')
  check(same.name === 'Alpha', 'rename to same name is no-op success')

  const renamed = store.rename(a.id, '  Gamma  ')
  check(renamed.name === 'Gamma', 'rename trims')
  check(store.list().find((k) => k.id === a.id)?.name === 'Gamma', 'rename persisted')

  let dup = false
  try {
    store.rename(b.id, 'Gamma')
  } catch (err) {
    dup = err?.fatiaoCode === 'E_KB_DUPLICATE_NAME'
  }
  check(dup, 'rename duplicate name throws E_KB_DUPLICATE_NAME')

  let empty = false
  try {
    store.rename(a.id, '   ')
  } catch (err) {
    empty = err instanceof Error && err.message.includes('不能为空')
  }
  check(empty, 'rename empty name throws')

  let missing = false
  try {
    store.rename('no-such-id', 'Nope')
  } catch (err) {
    missing = err?.fatiaoCode === 'E_KB_NOT_FOUND'
  }
  check(missing, 'rename missing id throws E_KB_NOT_FOUND')
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failed) {
  console.error(`FAILED ${failed}`)
  process.exit(1)
}
console.log('ok')
