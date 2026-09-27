import assert from 'node:assert/strict'
import { createPetState, DONE_MS } from './petState.js'

const pet = createPetState()
assert.equal(pet.get().mood, 'idle')
assert.equal(pet.onLog({ kind: 'queue_update' }), null, 'unrelated kinds do not move the pet')
assert.equal(pet.get().mood, 'idle')

assert.equal(pet.onLog({ kind: 'thinking', runId: 'r1' }).mood, 'thinking')
assert.equal(pet.onLog({ kind: 'assistant_text', runId: 'r1' }).mood, 'thinking')
assert.equal(pet.onLog({ kind: 'tool_start', runId: 'r1', call: { name: 'bash' } }).mood, 'working')
assert.equal(pet.get().label, 'bash')

assert.equal(pet.onLog({ kind: 'error', runId: 'r0' }), null, 'stale run dropped')
assert.equal(pet.get().label, 'bash')
assert.equal(pet.onLog({ kind: 'tool_start', runId: 'r2', call: { name: 'read' } }).mood, 'working', 'a tool starts a new run')
assert.equal(pet.get().label, 'read')

assert.equal(pet.onLog({ kind: 'error', runId: 'r2' }).mood, 'error')
assert.equal(pet.onLog({ kind: 'cancelled', runId: 'r2' }).mood, 'idle')
assert.equal(pet.onLog({ kind: 'done', runId: 'r2' }).mood, 'done')

await new Promise((r) => setTimeout(r, DONE_MS + 50))
assert.equal(pet.get().mood, 'idle', 'done falls back to idle')
pet.stop()
console.log('petState.selfcheck ok')
