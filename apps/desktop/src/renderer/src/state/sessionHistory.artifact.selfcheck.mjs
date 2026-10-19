// ponytail: immutable in-memory merge; reload reconciliation remains fallback
import assert from 'node:assert/strict'
import { mergeArtifactIntoSessions } from './sessionHistory.ts'

const a = { id: 'a', title: 'old' }
const b = { id: 'b', title: 'b' }
const session = { id: 's', artifacts: [a, b] }
const inserted = mergeArtifactIntoSessions([session], 's', { id: 'c', title: 'c' })
assert.deepEqual(inserted[0].artifacts.map((x) => x.id), ['a', 'b', 'c'])
const updated = mergeArtifactIntoSessions(inserted, 's', { id: 'a', title: 'new' })
assert.deepEqual(updated[0].artifacts.map((x) => x.id), ['a', 'b', 'c'])
assert.equal(updated[0].artifacts[0].title, 'new')
const sessions = [session]
assert.equal(mergeArtifactIntoSessions(sessions, 'missing', { id: 'c', title: 'c' }), sessions)
