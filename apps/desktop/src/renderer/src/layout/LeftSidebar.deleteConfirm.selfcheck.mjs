import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'LeftSidebar.tsx'), 'utf8')
const match = source.match(/export function nextDeleteConfirmId\([\s\S]*?\n\}/)
assert.ok(match, 'nextDeleteConfirmId helper must be exported')
const executable = match[0]
  .replace(/^export /, '')
  .replace('function nextDeleteConfirmId(current: string | null, event: DeleteConfirmEvent): string | null', 'function nextDeleteConfirmId(current, event)')
const nextDeleteConfirmId = new Function(`${executable}; return nextDeleteConfirmId`)()

assert.equal(nextDeleteConfirmId('A', { type: 'select', sessionId: 'B' }), null, 'selecting another row closes confirmation')
assert.equal(nextDeleteConfirmId('A', { type: 'select', sessionId: 'A' }), null, 'reselecting same row closes confirmation')
assert.equal(nextDeleteConfirmId(null, { type: 'open', sessionId: 'B' }), 'B', 'open tracks target session')
assert.equal(nextDeleteConfirmId('B', { type: 'delete-finished' }), null, 'delete completion clears target')
assert.equal(nextDeleteConfirmId('B', { type: 'delete-start' }), null, 'delete start clears target')
assert.equal(nextDeleteConfirmId('B', { type: 'active-change', sessionId: 'C' }), null, 'active-session change clears target')
assert.equal(nextDeleteConfirmId('B', { type: 'close', sessionId: 'C' }), 'B', 'closing unrelated confirm does not clear current target')
assert.equal(nextDeleteConfirmId('B', { type: 'close', sessionId: 'B' }), null, 'closing current confirm clears target')

console.log('LeftSidebar.deleteConfirm.selfcheck: 8 assertions passed')
