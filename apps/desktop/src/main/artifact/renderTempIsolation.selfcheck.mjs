/**
 * privateTemp / withPrivateTempDir selfcheck — the render path's scratch-dir isolation (P0-B7).
 * Run: node --import tsx apps/desktop/src/main/artifact/renderTempIsolation.selfcheck.mjs
 *
 * Guards the invariant that the PDF / raster / measure renderers now rely on: every render gets its
 * OWN dir (fatiao- prefix, 0700 on POSIX), the dir is gone once the work settles (return OR throw),
 * and concurrent/nested work never shares a dir. Everything is created under the OS temp root and
 * torn down here; a fixture that survives this run fails the check at the bottom.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename } from 'node:path'
import { createPrivateTempDir, withPrivateTempDir } from './privateTemp.ts'

let failures = 0
function check(label, cond, detail) {
  if (cond) console.log(`PASS: ${label}`)
  else {
    failures += 1
    console.error(`FAIL: ${label}${detail ? ` — ${detail}` : ''}`)
  }
}
const modeOf = (p) => statSync(p).mode & 0o777
const isPosix = process.platform !== 'win32'
const seen = []

// ① prefix + 0700 mode, and ③ the dir is gone when fn returns normally.
await withPrivateTempDir('fatiao-sc-', async (dir) => {
  seen.push(dir)
  check('dir basename carries the fatiao- prefix', basename(dir).startsWith('fatiao-'), basename(dir))
  if (isPosix) check('dir mode is 0700', modeOf(dir) === 0o700, modeOf(dir).toString(8))
  else check('dir exists (win32: mode not asserted)', existsSync(dir))
})
check('a returning fn leaves no dir behind', !existsSync(seen[0]), seen[0])

// ② two calls never hand back the same dir.
await withPrivateTempDir('fatiao-sc-', async (dir) => {
  seen.push(dir)
})
check('a second call gets a distinct dir', seen[1] !== seen[0], `${seen[0]} vs ${seen[1]}`)
check('the second dir is also removed', !existsSync(seen[1]))

// ④ a throwing fn: cleanup still happens AND the error is rethrown unchanged (same object).
const boom = new Error('render exploded')
let caught = null
try {
  await withPrivateTempDir('fatiao-sc-', async (dir) => {
    seen.push(dir)
    throw boom
  })
} catch (e) {
  caught = e
}
check('throwing fn rethrows the SAME error object', caught === boom, caught && caught.message)
check('throwing fn leaves no dir behind', !existsSync(seen[2]), seen[2])

// ⑤ nested calls: each owns its own dir, and an inner dir is removed once the inner fn settles
//    without disturbing the still-running outer dir.
let outerDir = null
let innerDir = null
await withPrivateTempDir('fatiao-outer-', async (od) => {
  outerDir = od
  check('outer dir exists while the inner call runs', existsSync(od))
  await withPrivateTempDir('fatiao-inner-', async (id) => {
    innerDir = id
    check('inner dir differs from outer', id !== od)
    check('both dirs exist simultaneously', existsSync(od) && existsSync(id))
  })
  check('inner dir removed on inner settle; outer still alive', !existsSync(innerDir) && existsSync(od))
})
check('outer dir removed once the outer fn settles', !existsSync(outerDir) && !existsSync(innerDir))

// ⑥ a prefix outside the fatiao- namespace is rejected — the selfcheck runner's garbage collector
//    keys off that prefix, so a dir outside it would leak with nothing tracking it.
let rejected = null
try {
  createPrivateTempDir('not-fatiao-')
} catch (e) {
  rejected = e
}
check('a non-fatiao prefix is rejected', rejected instanceof Error, rejected && rejected.message)

const leftovers = readdirSync(tmpdir()).filter(
  (n) => n.startsWith('fatiao-sc-') || n.startsWith('fatiao-outer-') || n.startsWith('fatiao-inner-'),
)
check('no fixture dir survives this run', leftovers.length === 0, leftovers.join(', '))

console.log(`renderTempIsolation.selfcheck: ${failures === 0 ? 'PASS' : `${failures} FAILURE(S)`}`)
process.exit(failures === 0 ? 0 : 1)
