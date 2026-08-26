/**
 * Source invariant: per-child ModelRuntime, no local/cloud split.
 * Product path (factories missing) is createAgentSession — never spawnRpcSession.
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

// RPC transport is gone — childSession must never mention spawnRpcSession.
assert(!childSession.includes('spawnRpcSession'), 'childSession has no spawnRpcSession')

// Product path is createAgentSession.
assert(childSession.includes('createAgentSession'), 'childSession contains createAgentSession')
assert(!/if\s*\(\s*!opts\.extensionFactories\s*\)\s*\{[\s\S]*?spawnRpcSession/.test(childSession),
  'no spawnRpcSession product branch')

// The in-process arm no longer throws when model/modelRuntime are missing;
// it resolves them via createChildModelRuntime.
assert(!/runChildSession in-process path requires model and modelRuntime/.test(childSession),
  'in-process arm does not require model and modelRuntime')

// ModelRuntime.create / setRuntimeApiKey / resolveModel remain inside
// createChildModelRuntime / in-process arm only.
assert(childSession.includes('ModelRuntime.create'), 'childSession creates ModelRuntime')
assert(childSession.includes('setRuntimeApiKey'), 'childSession re-applies api key')
assert(childSession.includes('resolveModel'), 'childSession resolveModel on child runtime')
assert(/async function createChildModelRuntime\([\s\S]*?\n\}/.test(childSession), 'createChildModelRuntime present')

// Missing model → resolve from dataRoot + modelOverride via resolveLlmConfig.
assert(/resolveLlmConfig\(\{\s*dataRoot,\s*override:\s*opts\.modelOverride\s*\}\)/.test(childSession),
  'createChildModelRuntime resolves llm config with modelOverride')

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
// Per-session (per-SubagentManager) cap: policy-driven via opts.maxConcurrent,
// falling back to the MAX_CONCURRENT constant. NOT a bare global constant.
assert(/const cap = this\.opts\.maxConcurrent\s*\?\?\s*MAX_CONCURRENT/.test(manager),
  'pump uses per-session cap (opts.maxConcurrent ?? MAX_CONCURRENT)')
assert(/this\.running\s*<\s*cap/.test(manager), 'pump compares running against per-session cap')

// RPC transport invariants.
assert(!/RpcClient\.start/.test(childSession), 'childSession has no RpcClient.start')
assert(!/runViaRpc\(/.test(childSession), 'childSession has no runViaRpc(')

console.log('\nchildRuntime.selfcheck: all passed')
