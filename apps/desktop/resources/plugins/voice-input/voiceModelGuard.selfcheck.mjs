#!/usr/bin/env node
// Plain-node selfcheck for the missing-model path. The client half is evaluated
// by the host (no exports), so this guards the source contract:
//   - no eager engine build on mount (first capture builds it)
//   - ensureEngine/click check the model payload before building/fetching
//   - the missing-model notice exists once in the config page, translated
//   - all nine locales carry config.modelMissing
// Run: node apps/desktop/resources/plugins/voice-input/voiceModelGuard.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const code = readFileSync(join(here, 'ui/client.js'), 'utf8')
const locales = JSON.parse(readFileSync(join(here, 'locales.json'), 'utf8'))

assert.equal(code.includes('void ensureEngine(true)'), false, 'mount must not preheat the engine')
const ensureIdx = code.indexOf('async function ensureEngine')
const guardIdx = code.indexOf('await resolveModelWithPayload(wanted)', ensureIdx)
const buildIdx = code.indexOf('loadTransformersRuntime()', ensureIdx)
assert.ok(ensureIdx > 0 && guardIdx > ensureIdx, 'ensureEngine resolves a model that actually has a payload')
assert.ok(buildIdx > guardIdx, 'runtime loads only after the payload check')
assert.ok(
  code.includes('async function resolveModelWithPayload') &&
    code.includes("for (const candidate of ['base', 'small', 'medium', 'turbo'])"),
  'a missing tier falls back to a bundled model instead of dead-ending',
)
assert.ok(
  code.includes("assets.read('models/' + key + '/files.json')") &&
    code.includes("assets.read('models/' + key + '/config.json')"),
  'presence check inspects bundled model files',
)
assert.ok(code.includes("await dlMarker(key)"), 'presence check honours a completed download marker')
assert.equal(
  (code.match(/modelMissing/g) || []).length >= 2,
  true,
  'config page and toast both use the translated missing-model key',
)
assert.ok(
  code.indexOf("'未安装语音模型'") < 0,
  'the exact Chinese string lives in locales.json, not inline twice',
)
for (const loc of ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']) {
  assert.ok(locales[loc] && locales[loc]['config.modelMissing'], `${loc} missing config.modelMissing`)
}
assert.equal(locales.zh['config.modelMissing'], '未安装语音模型')
console.log('PASS: voice-input builds lazily and reports a missing model once')
