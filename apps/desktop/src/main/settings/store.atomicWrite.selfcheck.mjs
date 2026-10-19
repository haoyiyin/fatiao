#!/usr/bin/env node
// ponytail: retries transient Windows rename locks; does not serialize independent processes.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { atomicWriteFileSync } = await import('./store.ts')
const dir = mkdtempSync(join(tmpdir(), 'fatiao-atomic-write-'))
try {
  const target = join(dir, 'settings.json')
  let calls = 0
  const delays = []
  atomicWriteFileSync(target, '{"ok":true}', {
    rename(from, to) {
      calls += 1
      if (calls <= 2) {
        const error = new Error('locked')
        error.code = 'EPERM'
        throw error
      }
      return renameSync(from, to)
    },
    sleep(ms) { delays.push(ms) },
  })
  assert.equal(calls, 3)
  assert.deepEqual(delays, [5, 10])
  assert.deepEqual(readdirSync(dir), ['settings.json'])
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log('PASS settings atomic write retries transient EPERM and leaves no tmp file')
