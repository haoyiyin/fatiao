import assert from 'node:assert/strict'
import { withTimeout } from './browserViewHost.ts'

const started = Date.now()
await assert.rejects(withTimeout(new Promise(() => {}), 20, 'Runtime.evaluate'), /Runtime\.evaluate/)
assert.ok(Date.now() - started < 250, 'timeout should settle promptly')
assert.equal(await withTimeout(Promise.resolve('fast'), 100, 'fast'), 'fast')
console.log('browserLockTimeout selfcheck: PASS')
