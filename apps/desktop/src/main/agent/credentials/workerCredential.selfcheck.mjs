#!/usr/bin/env node
/**
 * workerCredential.selfcheck — #166 sandbox key hand-off.
 *
 * Run: node apps/desktop/src/main/agent/credentials/workerCredential.selfcheck.mjs
 *
 * The worker is bare node (`ELECTRON_RUN_AS_NODE`), so it can NOT open
 * `credentials.enc`; the host resolves the run's key once and ships it in the
 * `start` frame. This gate pins the rules for WHAT goes into that frame, plus the
 * source-level invariants that are easy to regress silently:
 *
 *   (a) the frame carries exactly `{providerId, type:'api_key', key}` for a
 *       resolvable key;
 *   (b) nothing is sent when the key is missing/empty, when the store throws,
 *       when the id is blank; `plugin_*` providers DO resolve from the sealed
 *       store and return the exact frame shape;
 *   (c) applying a frame credential calls `setRuntimeApiKey` exactly once with
 *       the frame's values, and malformed frames are ignored (no throw);
 *   (d) SOURCE GUARDS: agentWorker.ts must NOT pass `credentials` to
 *       `ModelRuntime.create`, and MUST call `applyWorkerCredential`; workerHost.ts
 *       must build the field through `workerCredentialFor`; protocol.ts must
 *       declare the optional field.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { applyWorkerCredential, workerCredentialFor } from './workerCredential.ts'

const here = dirname(fileURLToPath(import.meta.url))
let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

// ── (a) resolvable key → the exact frame shape ──────────────────────────────
{
  const key = 'sk-sandbox-handoff-value'
  const out = workerCredentialFor('anthropic', (id) => (id === 'anthropic' ? key : undefined))
  check('(a) a resolvable key produces a frame credential', !!out && out.providerId === 'anthropic' && out.type === 'api_key' && out.key === key, JSON.stringify(out))
  check('(a) the frame shape is exactly {providerId,type,key}', !!out && Object.keys(out).sort().join(',') === 'key,providerId,type')
  check('(a) custom_ providers are handed off too', !!workerCredentialFor('custom_abc', () => 'sk-c'))
  check('(a) plugin_ providers resolve from the sealed store too', (() => {
    const out = workerCredentialFor('plugin_provider-foo', (id) => (id === 'plugin_provider-foo' ? 'sk-plugin-sealed' : undefined))
    return !!out && out.providerId === 'plugin_provider-foo' && out.type === 'api_key' && out.key === 'sk-plugin-sealed'
  })())
  check('(a) the providerId is trimmed', workerCredentialFor('  openai  ', () => 'sk-o')?.providerId === 'openai')
}

// ── (b) nothing is sent when it cannot be resolved ─────────────────────────
{
  check('(b) unknown provider (no key) → undefined', workerCredentialFor('anthropic', () => undefined) === undefined)
  check('(b) empty key → undefined', workerCredentialFor('anthropic', () => '') === undefined)
  check('(b) blank providerId → undefined', workerCredentialFor('   ', () => 'sk-x') === undefined)
  check('(b) non-string providerId → undefined', workerCredentialFor(undefined, () => 'sk-x') === undefined)
  check('(b) unresolved plugin_ provider → undefined', workerCredentialFor('plugin_foo', () => undefined) === undefined)
  check('(b) blank resolved plugin_ key → undefined', workerCredentialFor('plugin_foo', () => '') === undefined)
  check('(b) non-string resolved plugin_ key → undefined', workerCredentialFor('plugin_foo', () => 42) === undefined)
  check('(b) throwing resolver for plugin_ provider → undefined', workerCredentialFor('plugin_foo', () => { throw new Error('sealed store unavailable') }) === undefined)
  check('(b) a throwing store never fails the spawn', workerCredentialFor('anthropic', () => {
    throw new Error('keyring unavailable')
  }) === undefined)
  check('(b) a non-string key (bad store answer) → undefined', workerCredentialFor('anthropic', () => 42) === undefined)
}

// ── (c) worker-side application ────────────────────────────────────────────
{
  const calls = []
  const runtime = {
    setRuntimeApiKey: async (id, key) => {
      calls.push({ id, key })
    },
  }
  const applied = await applyWorkerCredential({ providerId: 'anthropic', type: 'api_key', key: 'sk-frame' }, runtime)
  check('(c) applying a frame credential calls setRuntimeApiKey once', calls.length === 1 && calls[0].id === 'anthropic' && calls[0].key === 'sk-frame')
  check('(c) it returns what it applied (for diagnostics)', !!applied && applied.key === 'sk-frame')

  calls.length = 0
  check('(c) undefined credential → nothing emitted', (await applyWorkerCredential(undefined, runtime)) === undefined && calls.length === 0)
  check('(c) malformed frames are ignored (no throw, no call)', (await (async () => {
    for (const bad of [
      null,
      {},
      { providerId: 'x', type: 'oauth', key: 'k' },
      { providerId: '', type: 'api_key', key: 'k' },
      { providerId: 'x', type: 'api_key', key: '' },
      { providerId: 'x', type: 'api_key' },
    ]) {
      try {
        await applyWorkerCredential(bad, runtime)
      } catch {
        return false
      }
    }
    return calls.length === 0
  })()))
}

// ── (d) source guards ──────────────────────────────────────────────────────
{
  const workerSrc = readFileSync(join(here, '..', 'sandbox', 'agentWorker.ts'), 'utf8')
  const hostSrc = readFileSync(join(here, '..', 'sandbox', 'workerHost.ts'), 'utf8')
  const protocolSrc = readFileSync(join(here, '..', 'sandbox', 'protocol.ts'), 'utf8')

  // The worker must not receive a credentials store: it has no safeStorage, so
  // a store there would resolve to nothing and look like "not configured".
  const workerCreate = sliceAround(workerSrc, 'const modelRuntime = await ModelRuntime.create({')
  check(
    '(d) agentWorker ModelRuntime.create is NOT given a credentials store',
    !!workerCreate && !workerCreate.includes('credentials:'),
    workerCreate,
  )
  check('(d) agentWorker still passes authPath (legacy $…/!… reference fallback)', !!workerCreate && workerCreate.includes('authPath: authPath(dataRoot)'))
  check('(d) agentWorker calls applyWorkerCredential(start.credential)', workerSrc.includes('applyWorkerCredential(start.credential'))
  // Ordering: the overlay must be applied BEFORE the "No credentials" gate.
  const applyIdx = workerSrc.indexOf('applyWorkerCredential(start.credential')
  const gateIdx = workerSrc.indexOf('No credentials for ')
  check('(d) the frame credential is applied BEFORE the No-credentials gate', applyIdx > 0 && gateIdx > applyIdx, `${applyIdx} vs ${gateIdx}`)

  check('(d) workerHost builds the frame field through workerCredentialFor', hostSrc.includes('workerCredentialFor(llm.provider'))
  check('(d) workerHost only adds the field when it resolved', hostSrc.includes('credential ? { credential } : {}'))
  check('(d) workerHost resolves through the per-root credential store', hostSrc.includes('getCredentialStore(dr).resolveApiKey'))

  check('(d) protocol.ts declares the optional start-frame credential', /credential\?:\s*\{\s*providerId:\s*string;\s*type:\s*'api_key';\s*key:\s*string\s*\}/.test(protocolSrc.replace(/\s+/g, ' ')))

  // Nothing in the hand-off path may write the key to disk.
  const credSrc = readFileSync(join(here, 'workerCredential.ts'), 'utf8')
  check('(d) workerCredential.ts performs no filesystem write', !/writeFileSync|appendFileSync|renameSync/.test(credSrc))
}

function sliceAround(src, marker, len = 400) {
  const i = src.indexOf(marker)
  return i < 0 ? '' : src.slice(i, i + len)
}

console.log(failed === 0 ? `\nOK: ${checks} assertions, 0 failure(s)` : `\nFAILED: ${failed}/${checks}`)
if (failed > 0) process.exitCode = 1
assert.ok(checks > 20)
