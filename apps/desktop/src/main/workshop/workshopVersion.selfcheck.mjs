// node --import tsx apps/desktop/src/main/workshop/workshopVersion.selfcheck.mjs
import assert from 'node:assert/strict'
import { comparePkgVersions, parsePkgVersion } from './workshopVersion.ts'

assert.deepEqual(parsePkgVersion('1.1.0-bundled'), [1, 1, 0])
assert.deepEqual(parsePkgVersion('  2.10.3 '), [2, 10, 3])
assert.equal(parsePkgVersion(undefined), null)
assert.equal(parsePkgVersion('v1.0'), null)

// the downgrade case the sync guard depends on
assert.equal(comparePkgVersions('1.0.2-bundled', '1.1.0-bundled'), -1)
assert.equal(comparePkgVersions('1.1.0-bundled', '1.0.2-bundled'), 1)
assert.equal(comparePkgVersions('1.1.0-bundled', '1.1.0'), 0)
assert.equal(comparePkgVersions('2.0.0', '1.9.9'), 1)
assert.equal(comparePkgVersions('1.10.0', '1.9.0'), 1)
// unparseable on either side -> no opinion, callers import as before
assert.equal(comparePkgVersions('nightly', '1.0.0'), null)
assert.equal(comparePkgVersions('1.0.0', undefined as unknown as string), null)

console.log('workshopVersion.selfcheck: PASS (11 assertions)')
