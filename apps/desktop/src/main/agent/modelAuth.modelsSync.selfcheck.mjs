#!/usr/bin/env node
/**
 * modelAuth models.json sync selfcheck — run:
 *   node apps/desktop/src/main/agent/modelAuth.modelsSync.selfcheck.mjs
 *
 * Proves a custom_* provider written in Fatiao's models.json shape is
 * visible to a fresh ModelRuntime (the RPC child path: no registerProvider).
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROVIDER = 'custom_64a73f96-f13a-4123-9125-030a81572034'
const MODEL = 'deepseek-v4-flash'

const dir = mkdtempSync(join(tmpdir(), 'fatiao-models-sync-'))
const agent = join(dir, 'agent')
mkdirSync(agent, { recursive: true })

const modelsJson = {
  providers: {
    [PROVIDER]: {
      name: 'router',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      models: [
        {
          id: MODEL,
          name: 'router',
          api: 'openai-completions',
          reasoning: false,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    },
  },
}
writeFileSync(join(agent, 'models.json'), JSON.stringify(modelsJson, null, 2))
writeFileSync(
  join(agent, 'auth.json'),
  JSON.stringify({ [PROVIDER]: { type: 'api_key', key: 'sk-test-not-used' } }, null, 2),
)

let failed = 0
function check(name, ok, detail) {
  if (ok) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

try {
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
  const rt = await ModelRuntime.create({
    authPath: join(agent, 'auth.json'),
    modelsPath: join(agent, 'models.json'),
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  const model = rt.getModel(PROVIDER, MODEL)
  check('getModel(custom_*, modelId) resolves', !!model, model ? '' : 'undefined')
  check('model.id', model?.id === MODEL, `got ${model?.id}`)
  check('model.provider', model?.provider === PROVIDER, `got ${model?.provider}`)
  check('hasConfiguredAuth', rt.hasConfiguredAuth(PROVIDER) === true)
  // round-trip: written file still {providers:{custom_*:...}}
  const disk = JSON.parse(readFileSync(join(agent, 'models.json'), 'utf8'))
  check('models.json top-level providers object', !!disk.providers?.[PROVIDER])
  check('provider.api openai-completions', disk.providers[PROVIDER].api === 'openai-completions')
} catch (err) {
  failed++
  console.log(`  FAIL runtime: ${err instanceof Error ? err.message : String(err)}`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

if (failed) {
  console.log(`modelAuth.modelsSync.selfcheck FAILED ${failed}`)
  process.exit(1)
}
console.log('modelAuth.modelsSync.selfcheck PASSED')
