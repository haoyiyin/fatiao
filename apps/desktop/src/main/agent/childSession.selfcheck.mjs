/**
 * Source invariant: per-child ModelRuntime, no local/cloud split.
 * Product path (factories missing) is createAgentSession — never spawnRpcSession.
 * Run: node apps/desktop/src/main/agent/childSession.selfcheck.mjs
 *
 * Moved out of agent/subagent/childRuntime.selfcheck.mjs when the host subagent
 * tree was deleted: the child session builder is the pack-facing
 * `api.createChildSession` port and STAYS on the host (packs cannot construct pi
 * sessions). The SubagentManager/types assertions that used to live here are now
 * covered by hostSubagent.selfcheck.mjs (the host runtime is a faithful port of the
 * deleted manager) and are intentionally not duplicated.
 */
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const dir = dirname(fileURLToPath(import.meta.url))
const childSession = readFileSync(join(dir, 'childSession.ts'), 'utf8')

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

// RPC transport invariants.
assert(!/RpcClient\.start/.test(childSession), 'childSession has no RpcClient.start')
assert(!/runViaRpc\(/.test(childSession), 'childSession has no runViaRpc(')

// Depth=1 child sessions never receive the host parent-only tools (#117).
for (const name of ['createHostAskExtension', 'createHostTodoExtension', 'createHostSubagentExtension']) {
  assert(!childSession.includes(name), `childSession surface excludes ${name}`)
}
const worker = readFileSync(join(dir, 'sandbox', 'agentWorker.ts'), 'utf8')
assert(/const childActiveTools = \['read', 'bash', 'edit', 'write', \.\.\.bridgedToolNames\]/.test(worker),
  'worker childActiveTools excludes ask_question / todo / subagent_*')
assert(/const childFactories: Array<\(pi: any\) => void> = \[\s*createWorkerToolsExtension/.test(worker),
  'worker childFactories does not include host parent-only tool extensions')
console.log('\nchildSession.selfcheck: all passed')
