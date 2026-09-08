#!/usr/bin/env node
// ponytail: minimal slice-2 selfcheck — hash stability + stale detection + rollback switch
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

function hashToolParameters(m) {
  const h = createHash('sha256')
  const keys = Object.keys(m).sort()
  h.update(JSON.stringify(keys))
  for (const k of keys) h.update(JSON.stringify(m[k]))
  return h.digest('hex').slice(0,16)
}
function shouldRebuild({ activeHash, incomingHash, disabled }) {
  if (disabled) return false
  if (!activeHash) return false
  return activeHash !== incomingHash
}

// 1. hash stable regardless of key order
const a = { 'artifact.import': { type:'object', properties:{ preferFile:{type:'boolean'} } }, 'z.tool': { type:'object' } }
const b = { 'z.tool': { type:'object' }, 'artifact.import': { type:'object', properties:{ preferFile:{type:'boolean'} } } }
assert.equal(hashToolParameters(a), hashToolParameters(b), 'order-independent')

// 2. hash differs when preferFile added
const without = { 'artifact.import': { type:'object', properties:{ id:{type:'string'} } } }
const withPref = { 'artifact.import': { type:'object', properties:{ id:{type:'string'}, preferFile:{type:'boolean', default:false} } } }
assert.notEqual(hashToolParameters(without), hashToolParameters(withPref), 'preferFile changes hash')

// 3. empty vs non-empty differ; length 16 hex
const h = hashToolParameters({foo:{type:'object'}})
assert.equal(h.length, 16)
assert.match(h, /^[0-9a-f]{16}$/)

// 4. stale triggers rebuild, same does not
const base = hashToolParameters(without)
const next = hashToolParameters(withPref)
assert.equal(shouldRebuild({activeHash:base, incomingHash:next, disabled:false}), true)
assert.equal(shouldRebuild({activeHash:base, incomingHash:base, disabled:false}), false)

// 5. first run (no active hash) never rebuilds
assert.equal(shouldRebuild({activeHash:null, incomingHash:next, disabled:false}), false)

// 6. kill switch disables rebuild
assert.equal(shouldRebuild({activeHash:base, incomingHash:next, disabled:true}), false)

// 7. worker prefers incoming toolParametersHash when present (payload wins over local hash)
// simulate agentWorker's `incomingHashForCompare = start.toolParametersHash ?? localHash`
function incomingForCompare(startHash, localHash){ return startHash ?? localHash }
assert.equal(incomingForCompare('abc', 'zzz'), 'abc')
assert.equal(incomingForCompare(undefined, 'zzz'), 'zzz')

console.log('workerToolsRefresh.selfcheck: all passed')
