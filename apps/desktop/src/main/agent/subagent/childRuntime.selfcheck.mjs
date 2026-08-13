/**
 * Source invariant: per-child ModelRuntime, no local/cloud split.
 * Run: node apps/desktop/src/main/agent/subagent/childRuntime.selfcheck.mjs
 */
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const dir = dirname(fileURLToPath(import.meta.url))
const childSession = readFileSync(join(dir, 'childSession.ts'), 'utf8')
const manager = readFileSync(join(dir, 'SubagentManager.ts'), 'utf8')
const types = readFileSync(join(dir, 'types.ts'), 'utf8')

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

assert(childSession.includes('ModelRuntime.create'), 'childSession creates ModelRuntime')
assert(childSession.includes('setRuntimeApiKey'), 'childSession re-applies api key')
assert(childSession.includes('resolveModel'), 'childSession resolveModel on child runtime')

const createCall = childSession.match(/createAgentSession\(\{[\s\S]*?\}\)/)
assert(!!createCall, 'createAgentSession call found')
assert(!/modelRuntime:\s*opts\.modelRuntime/.test(createCall[0]), 'createAgentSession does not use opts.modelRuntime')
assert(/modelRuntime:\s*childRuntime/.test(createCall[0]), 'createAgentSession uses childRuntime')

const banned = /localInference|singleFlight|single-flight|isLocalModel/
assert(!banned.test(childSession), 'childSession has no local/cloud branch')
assert(!banned.test(manager), 'SubagentManager has no local/cloud branch')
assert(!banned.test(types), 'types has no local/cloud branch')
// loopback as a LAN heuristic would live next to those; allow URL strings elsewhere
assert(!/isLoopback|localInference/.test(childSession + manager + types), 'no loopback/localInference heuristic')

assert(/MAX_CONCURRENT\s*=\s*10/.test(types), 'MAX_CONCURRENT = 10')
assert(/this\.running\s*<\s*MAX_CONCURRENT/.test(manager), 'pump uses MAX_CONCURRENT only')

console.log('\nchildRuntime.selfcheck: all passed')
