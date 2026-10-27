#!/usr/bin/env node
/**
 * customModels/tools.selfcheck.mjs — run:
 *   node --import tsx apps/desktop/src/main/agent/customModels/tools.selfcheck.mjs
 *
 * The three `models-*` agent tools survived the `models` pack deletion (user
 * decision 2026-10-27) and are now host tools. This pins the contract the model
 * actually depends on:
 *
 *   · the three names exist in the shared registry after one registration call
 *     (boot registers them next to the other static host groups);
 *   · the tools still take the tools.json KEBAB-CASE argument names
 *     (`base-url` / `model-id`), and a missing one is rejected with that name in
 *     the message — a model that reads `baseUrl` would retry forever;
 *   · a rejected call leaves every store byte-identical;
 *   · `models-list` never leaks a key value (hasKey is the whole story).
 *
 * Plain node cannot import `.ts`; the documented invocation is `--import tsx`.
 */
process.env['PI_OFFLINE'] = '1'

import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-custommodels-tools-'))
process.env['FATIAO_DATA_ROOT'] = dataRoot

const settingsPath = join(dataRoot, 'settings.json')
const modelsJsonPath = join(dataRoot, 'agent', 'models.json')
const credentialsPath = join(dataRoot, 'agent', 'credentials.enc')

const { setSettingsDataRoot } = await import('../../settings/store.ts')
setSettingsDataRoot(dataRoot)
const modelAuth = await import('../modelAuth.ts')
modelAuth.setModelAuthDataRoot(dataRoot)
const { registerCustomModelTools, CUSTOM_MODEL_TOOL_NAMES } = await import('./tools.ts')
const { getTool, invokeTool } = await import('../../tools/registry.ts')
const { setCustomModelKey } = await import('./store.ts')

let passed = 0
let failed = 0

function check(name, cond, extra) {
  if (cond) {
    passed += 1
    console.log(`PASS  ${name}`)
  } else {
    failed += 1
    console.log(`FAIL  ${name}${extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`)
  }
}

const sha256 = (file) => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : '-')
const fileHashes = () => ({ settings: sha256(settingsPath), models: sha256(modelsJsonPath), credentials: sha256(credentialsPath) })
const sameHashes = (a, b) => a.settings === b.settings && a.models === b.models && a.credentials === b.credentials

try {
  // ── 1. registration ──
  registerCustomModelTools()
  for (const name of ['models-list', 'models-add', 'models-remove']) {
    check(`${name} is registered`, CUSTOM_MODEL_TOOL_NAMES.includes(name) && !!getTool(name))
  }

  // ── 2. models-add with kebab-case arguments builds a row ──
  const added = await invokeTool('models-add', {
    name: 'DeepSeek',
    'base-url': 'https://api.deepseek.test/v1',
    'model-id': 'deepseek-chat',
    'context-window': 128000,
    'max-tokens': 8192,
  })
  check('models-add: ok envelope', added.ok === true, added)
  check(
    'models-add: row carries prefixed name + kebab values',
    added.ok === true &&
      added.value.name === 'Custom Models / DeepSeek' &&
      added.value.baseUrl === 'https://api.deepseek.test/v1' &&
      added.value.modelId === 'deepseek-chat' &&
      added.value.contextWindow === 128000 &&
      added.value.maxTokens === 8192,
    added,
  )
  const rowId = added.ok === true ? added.value.id : ''

  const addedDefaults = await invokeTool('models-add', {
    name: 'NoLimits',
    'base-url': 'https://api.example.test/v1',
    'model-id': 'm',
  })
  check(
    'models-add: omitted limits land as concrete defaults',
    addedDefaults.ok === true && addedDefaults.value.contextWindow === 65536 && addedDefaults.value.maxTokens === 16384,
    addedDefaults,
  )

  // ── 3. missing required kebab field → envelope naming the field, no writes ──
  const before = fileHashes()
  const missing = await invokeTool('models-add', {
    name: 'NoUrl',
    'model-id': 'm',
  })
  check('models-add: missing base-url rejected', missing.ok === false, missing)
  check(
    'models-add: message names the kebab-case field (base-url)',
    missing.ok === false && String(missing.message).includes('base-url'),
    missing,
  )
  const badRange = await invokeTool('models-add', {
    name: 'BadRange',
    'base-url': 'https://api.example.test/v1',
    'model-id': 'm',
    'context-window': 4095,
  })
  check('models-add: out-of-range context-window rejected', badRange.ok === false, badRange)
  const badUrl = await invokeTool('models-add', {
    name: 'BadUrl',
    'base-url': 'ftp://api.example.test/v1',
    'model-id': 'm',
  })
  check('models-add: non-http(s) base-url rejected', badUrl.ok === false, badUrl)
  check('models-add: rejected calls leave every store byte-identical', sameHashes(before, fileHashes()))

  // ── 4. models-remove on an unknown id ──
  const removeUnknown = await invokeTool('models-remove', { id: 'custom_does-not-exist' })
  check('models-remove: unknown id rejected', removeUnknown.ok === false, removeUnknown)

  // ── 5. models-list never leaks a key value ──
  const SECRET = 'sk-tools-selfcheck-secret'
  const keyed = await setCustomModelKey({ id: rowId, apiKey: SECRET })
  check('setup: key stored on the new row', keyed.ok === true, keyed)
  const listed = await invokeTool('models-list', {})
  check('models-list: ok envelope', listed.ok === true, listed)
  const payload = JSON.stringify(listed)
  check('models-list: no key plaintext in the payload', !payload.includes(SECRET))
  check(
    'models-list: rows expose hasKey only',
    listed.ok === true &&
      Array.isArray(listed.value) &&
      listed.value.length === 2 &&
      listed.value.find((r) => r.id === rowId)?.hasKey === true &&
      !('apiKey' in listed.value.find((r) => r.id === rowId)),
    listed,
  )

  // ── 6. models-remove deletes a real row ──
  const removed = await invokeTool('models-remove', { id: rowId })
  check('models-remove: existing id removed', removed.ok === true && removed.value.id === rowId, removed)
  const after = await invokeTool('models-list', {})
  check('models-remove: row gone from models-list', after.ok === true && !after.value.some((r) => r.id === rowId), after)
} catch (err) {
  failed += 1
  console.log(`FAIL  threw: ${err instanceof Error ? err.stack : String(err)}`)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
