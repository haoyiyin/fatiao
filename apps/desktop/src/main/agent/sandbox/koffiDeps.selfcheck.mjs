#!/usr/bin/env node
/**
 * koffiDeps.selfcheck.mjs — QA1020 / D3 guard: the koffi native payloads must
 * never be hard `dependencies` of the app.
 *
 * Why: `@koromix/koffi-win32-arm64` and `@koromix/koffi-win32-x64` carry a
 * platform restriction (`cpu`/`os` in their own manifest). As HARD deps they
 * make `npm install` on Windows x64 die before anything runs:
 *   EBADPLATFORM notsup ... wanted {"cpu":"arm64"} (current: {"cpu":"x64"})
 * (measured). npm skips platform-incompatible packages ONLY when they are
 * optional — hence optionalDependencies + `koffi` itself kept hard (koffi's own
 * loader picks the right native at runtime and its optionalDependencies pull in
 * whichever one matches the host).
 *
 * This is a static manifest assertion on purpose: the real `npm install`
 * reproduction needs network and minutes, the manifest shape is the cause.
 *
 * Run: node apps/desktop/src/main/agent/sandbox/koffiDeps.selfcheck.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// .../apps/desktop/src/main/agent/sandbox -> .../apps/desktop
const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..', '..', '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const deps = pkg.dependencies ?? {}
const optional = pkg.optionalDependencies ?? {}

const NATIVES = [
  ['@koromix/koffi-win32-arm64', '3.1.2'],
  ['@koromix/koffi-win32-x64', '3.1.2'],
]
const KOFFI_RANGE = '^3.1.2'

let failed = 0
function check(label, cond) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// 1. the manifest this check reads is the app manifest, not a random one
check(
  'reads apps/desktop/package.json (name is fatiao-desktop)',
  pkg.name === 'fatiao-desktop',
)

// 2. both natives live in optionalDependencies, pinned to the same version as before
for (const [name, version] of NATIVES) {
  check(
    `${name} is in optionalDependencies at ${version}`,
    optional[name] === version,
  )
}

// 3. NEITHER native is a hard dependency (this is the EBADPLATFORM trigger)
for (const [name] of NATIVES) {
  check(`${name} is NOT in dependencies`, !(name in deps))
}

// 4. any future koffi platform payload must be optional too — a hard one
//    reintroduces the exact `npm install` failure for every other arch
const hardKoffiNatives = Object.keys(deps).filter((k) => k.startsWith('@koromix/'))
check(
  'no @koromix/* platform payload is a hard dependency',
  hardKoffiNatives.length === 0,
)

// 5. koffi itself stays a HARD dependency (the JS loader is what imports the native)
check(`koffi stays a hard dependency at ${KOFFI_RANGE}`, deps.koffi === KOFFI_RANGE)
check('koffi is not demoted to optionalDependencies', !('koffi' in optional))

// 6. the move must not have emptied/removed the entries (a deletion would also
//    silence the EBADPLATFORM error while losing the pinned payload)
check(
  'both natives are still present somewhere in the manifest (not deleted)',
  NATIVES.every(([n]) => n in deps || n in optional),
)

if (failed) {
  console.error(`\nkoffiDeps.selfcheck: ${failed} assertion(s) FAILED`)
  process.exit(1)
}
console.log('\nkoffiDeps.selfcheck: all passed')
